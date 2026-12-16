# syntax=docker/dockerfile:1
# Build context: repository root (see infra/docker-compose.yml).
# The Alpine release is pinned, not floating: the runtime stage needs the pg_dump / pg_restore that
# match the database's major version (postgis/postgis:16), and each Alpine release carries only a
# few Postgres majors. Alpine 3.24 has postgresql16-client; 3.25 (what plain node:22-alpine moved
# to in Dec 2026) has only 17-19. Verified 2026-12-16 (docs/COSTS.md). Before moving to a newer
# Alpine, check its package index still has postgresql16-client, or move the database up first.
ARG NODE_IMAGE=node:22-alpine3.24
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/api/package.json services/api/
# Optional extra CA for networks with a TLS-intercepting proxy:
#   docker build --secret id=npm_ca,src=/path/to/ca.crt ...   (never baked into the image)
RUN --mount=type=secret,id=npm_ca,required=false \
    if [ -f /run/secrets/npm_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca; fi; \
    npm ci --workspaces --include-workspace-root --ignore-scripts \
 && test -x node_modules/.bin/tsc
COPY packages/shared packages/shared
COPY services/api services/api
RUN ./node_modules/.bin/tsc -b packages/shared services/api \
 && npm prune --omit=dev --workspaces --include-workspace-root

FROM ${NODE_IMAGE}
ENV NODE_ENV=production DRAYVISION_ROOT=/app
WORKDIR /app
# Phase 13: the worker's daily backups and restore drills run pg_dump / pg_restore. They match the
# server's major version (16): a newer pg_dump's output isn't guaranteed to restore into an older
# server, and the drill restores with --exit-on-error. The version check makes a missing package
# or tool fail the image build instead of the first backup.
RUN apk add --no-cache postgresql16-client \
 && pg_dump --version && pg_restore --version
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/packages/shared/package.json packages/shared/
COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/services/api/package.json services/api/
COPY --from=build /app/services/api/dist services/api/dist
COPY --from=build /app/services/api/migrations services/api/migrations
# Data (restrictions/facilities manifests) and routing data-version are mounted at runtime.
# var/contributions (Phase 10 photos) and var/backups (Phase 13) are writable volumes; a new named
# volume takes this ownership.
RUN mkdir -p data services/routing var/contributions var/backups && chown -R node:node var
USER node
EXPOSE 8080
# Healthy = ready: the startup sequence passed (config, keys, DB, routing + extract version,
# rights, safety). /ready is 503 until then and whenever a re-check fails.
HEALTHCHECK --interval=10s --timeout=3s --start-period=60s --retries=10 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "services/api/dist/src/server.js"]
