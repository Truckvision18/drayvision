#!/usr/bin/env bash
# Routing tests on the REAL NY/NJ graph (Phase 4 acceptance).
#
#   services/routing/nynj-it.sh [services/routing/extracts/nynj-metro-YYYY-MM-DD.osm.pbf]
#
# 1. builds tiles with the production builder (Docker, pinned Valhalla image)
# 2. rebuilds them and requires byte-identical tiles (reproducibility) — skip with SKIP_REBUILD=1
# 3. serves them from the pinned Valhalla container on a private loopback port
# 4. runs services/routing/test/nynj.it.test.ts against it, then removes the container
#
# Get the extract first: services/routing/fetch-extract.sh <YYYY-MM-DD>
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
PBF="${1:-$(ls -1 "$HERE"/extracts/nynj-metro-*.osm.pbf 2>/dev/null | sort | tail -1)}"
[[ -n "$PBF" && -f "$PBF" ]] || { echo "ERROR: no NY/NJ extract — run services/routing/fetch-extract.sh <YYYY-MM-DD> first" >&2; exit 1; }
PORT="${VALHALLA_NYNJ_PORT:-8904}"
WORK="${NYNJ_WORK_DIR:-$HERE/.nynj-it}"
NAME="dv-nynj-it-$$"
IMAGE="${VALHALLA_IMAGE:-ghcr.io/valhalla/valhalla-scripted@sha256:6238809f9dc3057743d70a20efd3911ec38e458bfa13a0601909b58f68dfd956}"

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT
mkdir -p "$WORK"

echo "==> Build 1: $(basename "$PBF")"
VALHALLA_TILES_DIR="$WORK/a" DATA_VERSION_FILE="$WORK/a.json" "$HERE/build-tiles.sh" "$PBF" >"$WORK/build-a.log" 2>&1 || { tail -40 "$WORK/build-a.log"; exit 1; }
TILES_SHA="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["tilesSha256"])' "$WORK/a.json")"
echo "    tilesSha256 $TILES_SHA ($(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["tileCount"])' "$WORK/a.json") tiles)"

if [[ "${SKIP_REBUILD:-0}" != "1" ]]; then
  echo "==> Build 2 (must be byte-identical)"
  VALHALLA_TILES_DIR="$WORK/b" DATA_VERSION_FILE="$WORK/b.json" "$HERE/build-tiles.sh" "$PBF" "" "$TILES_SHA" >"$WORK/build-b.log" 2>&1 || { tail -20 "$WORK/build-b.log"; exit 1; }
  echo "    reproduced: identical tiles"
  find "$WORK/b" -mindepth 1 -delete && rmdir "$WORK/b"
fi

echo "==> Serving with $IMAGE on 127.0.0.1:$PORT"
docker run -d --name "$NAME" -p "127.0.0.1:$PORT:8002" -v "$WORK/a:/custom_files" \
  -e use_tiles_ignore_pbf=True -e force_rebuild=False -e build_admins=False -e build_time_zones=False \
  -e build_tar=False -e use_default_speeds_config=False -e server_threads=2 "$IMAGE" >/dev/null
for _ in $(seq 1 120); do
  curl -fsS "http://127.0.0.1:$PORT/status" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS "http://127.0.0.1:$PORT/status" >/dev/null || { docker logs "$NAME" | tail -30; exit 1; }

CORRIDORS="$HERE/fixtures/nynj-corridors.json"
EXTRACT_NAME="$(basename "$PBF")"
if [[ ! -f "$CORRIDORS" ]] || ! grep -q "\"source\": \"$EXTRACT_NAME\"" "$CORRIDORS"; then
  echo "==> Discovering height-differentiated corridors in $EXTRACT_NAME (scripts/find_corridors.py)"
  "${PYTHON:-python3}" -I "$HERE/scripts/find_corridors.py" "$PBF" "http://127.0.0.1:$PORT" "$CORRIDORS" "${CORRIDOR_CANDIDATES:-300}"
fi

echo "==> NY/NJ routing tests"
cd "$ROOT"
VALHALLA_NYNJ_URL="http://127.0.0.1:$PORT" VALHALLA_NYNJ_DATA_VERSION="$WORK/a.json" \
  npx vitest run --config services/routing/vitest.it.config.ts services/routing/test/nynj.it.test.ts
