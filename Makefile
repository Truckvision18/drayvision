SHELL := /bin/bash
COMPOSE := docker compose -f infra/docker-compose.yml --env-file .env

.DEFAULT_GOAL := help
.PHONY: help setup install env up up-routing down logs ps test test-node test-mobile test-pg typecheck check smoke rights-doc migrate routing-deps tiles routing-it extract routing-nynj golden restrictions-fetch restrictions-build pilot-up pilot-down pilot-ps pilot-logs prod-up prod-down prod-ps prod-logs ops-drill

help: ## Show targets
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  %-14s %s\n", $$1, $$2}'

setup: install env up smoke ## Install deps, create .env, start local infra, run smoke test

install: ## Install all dependencies (workspaces + mobile)
	@node -e 'const [maj,min]=process.versions.node.split(".").map(Number); if (maj<20||(maj===20&&min<11)) { console.error("Node >= 20.11 required (mobile toolchain: >= 22.11), found "+process.versions.node); process.exit(1) }'
	npm install
	npm --prefix apps/mobile install

env: ## Copy infra/.env.example to .env if missing
	@if [ ! -f .env ]; then cp infra/.env.example .env && echo "Created .env from infra/.env.example — fill in your keys."; else echo ".env exists — leaving it alone."; fi

# No --wait here: the api container is healthy only when ready, and dev isn't ready until a routing
# graph is built and served (make up-routing). Compose still starts api + worker only once db +
# cache are healthy; `make smoke` then checks the API (and accepts that one gap in dev).
up: env ## Start api + worker + db + cache (docker compose); `make smoke` checks the API
	$(COMPOSE) up -d --build
	@echo "Stack started. The API reports ready once a routing graph is served (make up-routing); until then /health says not ready at ROUTING. Check: make smoke"

# The API reads services/routing/data-version.json once, at startup, so it is recreated here to load
# the graph just built; --wait then holds until it is ready (healthy), or fails.
up-routing: env ## Serve the built tiles with Valhalla, restart the API on them, wait until ready
	@test -f services/routing/data-version.json || { echo "No routing graph yet: build the tiles first (services/routing/README.md)"; exit 1; }
	$(COMPOSE) --profile routing up -d --wait valhalla
	$(COMPOSE) up -d --force-recreate --wait api worker

down: ## Stop the local stack
	$(COMPOSE) --profile routing down

logs: ## Tail stack logs
	$(COMPOSE) logs -f --tail=100

ps: ## Show stack status
	$(COMPOSE) ps

test: test-node test-mobile ## Run all unit tests (no keys, no Docker needed)

test-node:
	npm run test:node

test-mobile:
	npm run test:mobile

test-pg: ## Store behaviour suites (profiles, map usage, safety, contributions, ports, sponsored + metrics) against the compose Postgres (make up first)
	PG_IT_URL=$${PG_IT_URL:-postgres://drayvision:drayvision@localhost:5432/drayvision} npx vitest run services/api/test/profile-repo.test.ts services/api/test/map-usage.test.ts services/api/test/safety-store.test.ts services/api/test/contribution-store.test.ts services/api/test/port-store.test.ts services/api/test/sponsored-store.test.ts

typecheck: ## Strict TypeScript across api, shared, mobile
	npm run typecheck

check: typecheck test ## Typecheck + tests

smoke: ## Fail loudly on missing keys, then verify /health on the running stack
	npx tsx scripts/smoke.ts

routing-deps: ## Install the local routing toolchain (pyvalhalla + pyosmium; use a venv)
	pip install -r services/routing/requirements.txt

tiles: ## Build Valhalla tiles: make tiles EXTRACT=services/routing/extracts/<region>-<YYYY-MM-DD>.osm.pbf SHA=<sha256> [VALHALLA_BUILDER=local]
	@test -n "$(EXTRACT)" || { echo "usage: make tiles EXTRACT=<region-YYYY-MM-DD.osm.pbf> SHA=<sha256>"; exit 1; }
	services/routing/build-tiles.sh "$(EXTRACT)" $(SHA)

routing-it: ## Real-Valhalla integration tests on the synthetic network (needs routing-deps)
	services/routing/it.sh

extract: ## Fetch + clip the dated NY/NJ extract: make extract DATE=YYYY-MM-DD (needs osmium-tool)
	@test -n "$(DATE)" || { echo "usage: make extract DATE=YYYY-MM-DD"; exit 1; }
	services/routing/fetch-extract.sh "$(DATE)"

routing-nynj: ## Build (twice, must be identical), serve in Docker and test on the real NY/NJ graph
	services/routing/nynj-it.sh $(EXTRACT)

golden: ## Phase 5 release gate: golden-route corpus (100%), fuzz, safety + replay tests
	npx vitest run services/api/test/golden.test.ts services/api/test/safety-fuzz.test.ts services/api/test/safety.test.ts services/api/test/safety-api.test.ts services/api/test/restrictions-ingest.test.ts

restrictions-fetch: ## Download the official restriction sources: make restrictions-fetch [DATE=YYYY-MM-DD]
	npx tsx scripts/restrictions.ts fetch $(if $(DATE),--date $(DATE),)

restrictions-build: ## Build a restriction dataset version: make restrictions-build RAW=data/raw/restrictions/<date> [PUBLISH=1]
	@test -n "$(RAW)" || { echo "usage: make restrictions-build RAW=data/raw/restrictions/<date> [PUBLISH=1]"; exit 1; }
	npx tsx scripts/restrictions.ts build --raw $(RAW) $(if $(PUBLISH),--publish,)

rights-doc: ## Regenerate docs/RIGHTS.md from the rights registry
	npm run rights:doc

migrate: ## Apply DB migrations to $$DATABASE_URL
	npm -w @drayvision/api run migrate

# ---- Phase 13: pilot / prod stacks (separate env files, keys, volumes, budgets) ----------------
PILOT := GIT_SHA=$$(git rev-parse --short HEAD) docker compose --env-file .env.pilot -f infra/docker-compose.pilot.yml
PROD := GIT_SHA=$$(git rev-parse --short HEAD) docker compose --env-file .env.prod -f infra/docker-compose.prod.yml

pilot-up: ## Pilot stack: api, routing, worker, db, cache (+ migrate). Needs .env.pilot and built tiles
	@test -f .env.pilot || { echo "Missing .env.pilot: cp infra/env/pilot.env.example .env.pilot and fill in the PILOT keys"; exit 1; }
	@test -f services/routing/data-version.json || { echo "No routing graph: build the dated tile set first (make tiles EXTRACT=... SHA=...)"; exit 1; }
	$(PILOT) up -d --build
	@echo "Startup sequence running. /health and /ready answer 503 until it passes."

pilot-down: ## Stop the pilot stack (volumes are kept)
	$(PILOT) down

pilot-ps: ## Pilot stack status
	$(PILOT) ps

pilot-logs: ## Tail pilot logs
	$(PILOT) logs -f --tail=100

prod-up: ## Production stack (its own .env.prod, keys, volumes and budget)
	@test -f .env.prod || { echo "Missing .env.prod: cp infra/env/prod.env.example .env.prod and fill in the PROD keys"; exit 1; }
	@test -f services/routing/data-version.json || { echo "No routing graph: build the dated tile set first (make tiles EXTRACT=... SHA=...)"; exit 1; }
	$(PROD) up -d --build

prod-down: ## Stop the production stack (volumes are kept)
	$(PROD) down

prod-ps: ## Production stack status
	$(PROD) ps

prod-logs: ## Tail production logs
	$(PROD) logs -f --tail=100

ops-drill: ## Phase 13 drills on a throwaway database: backup + restore, shared meter, alerts (PG_IT_URL=...)
	@test -n "$(PG_IT_URL)" || { echo "usage: make ops-drill PG_IT_URL=postgres://user@host:port/db (the user must be allowed to CREATE DATABASE)"; exit 1; }
	PG_IT_URL=$(PG_IT_URL) npx vitest run services/api/test/ops-pg.test.ts
