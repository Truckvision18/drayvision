#!/usr/bin/env bash
# Reproducible Valhalla tile build from a DATED OSM extract (Phase 4).
#
#   services/routing/build-tiles.sh <path/to/<region>-YYYY-MM-DD.osm.pbf> [extract-sha256] [expected-tiles-sha256]
#
# Builders (same Valhalla version either way — keep VALHALLA_VERSION, the image digest and
# requirements.txt in step):
#   VALHALLA_BUILDER=docker (default)  $VALHALLA_IMAGE (pinned by digest) — also builds the admin DB
#   VALHALLA_BUILDER=local             valhalla_build_* from `pip install -r services/routing/requirements.txt`
#                                      (no admin DB; fine for tests and dev)
#
# Reproducibility: same extract (sha256) + same Valhalla build + same config → byte-identical tiles.
#  - nothing is downloaded during the build (no time-zone DB, no default-speeds file);
#  - no tarball (tar headers carry mtimes); tiles are served from the tile directory;
#  - service config overrides come from valhalla-overrides.json (versioned in git);
#  - the build records `tilesSha256` (hash of every tile's sha256, sorted by path). Pass it back as
#    the 3rd argument to prove a rebuild is identical — the script fails if it isn't.
#
# The extract filename MUST be <region>-<YYYY-MM-DD>.osm.pbf; that date is the routing graph
# version stamped on every route (data_versions.routing_graph).
#
# Output: $VALHALLA_TILES_DIR (default services/routing/valhalla_tiles/, git-ignored) and
#         $DATA_VERSION_FILE (default services/routing/data-version.json).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PBF="${1:?usage: build-tiles.sh <region-YYYY-MM-DD.osm.pbf> [extract-sha256] [expected-tiles-sha256]}"
EXPECTED_SHA="${2:-}"
EXPECTED_TILES_SHA="${3:-${EXPECTED_TILES_SHA256:-}}"
VALHALLA_VERSION="${VALHALLA_VERSION:-3.9.1}"
# 3.9.1, pinned by digest so "the same build" means the same engine bytes.
VALHALLA_IMAGE="${VALHALLA_IMAGE:-ghcr.io/valhalla/valhalla-scripted@sha256:6238809f9dc3057743d70a20efd3911ec38e458bfa13a0601909b58f68dfd956}"
BUILDER="${VALHALLA_BUILDER:-docker}"
THREADS="${VALHALLA_BUILD_THREADS:-$(nproc)}"
OUT="${VALHALLA_TILES_DIR:-$HERE/valhalla_tiles}"
DATA_VERSION_FILE="${DATA_VERSION_FILE:-$HERE/data-version.json}"
OVERRIDES="$HERE/valhalla-overrides.json"

[[ -f "$PBF" ]] || { echo "ERROR: extract not found: $PBF" >&2; exit 1; }
PBF="$(cd "$(dirname "$PBF")" && pwd)/$(basename "$PBF")"

NAME="$(basename "$PBF" .osm.pbf)"
DATE="$(grep -oE '[0-9]{4}-[0-9]{2}-[0-9]{2}$' <<<"$NAME" || true)"
[[ -n "$DATE" ]] || { echo "ERROR: extract filename must be <region>-<YYYY-MM-DD>.osm.pbf" >&2; exit 1; }
REGION="${NAME%-"$DATE"}"
[[ -n "$REGION" && "$REGION" != "$NAME" ]] || REGION="unknown"

SHA="$(sha256sum "$PBF" | cut -d' ' -f1)"
if [[ -n "$EXPECTED_SHA" && "$SHA" != "$EXPECTED_SHA" ]]; then
  echo "ERROR: sha256 mismatch for $PBF" >&2
  echo "  expected $EXPECTED_SHA" >&2
  echo "  actual   $SHA" >&2
  exit 1
fi

# Validate the builder and its toolchain BEFORE touching the output directory.
case "$BUILDER" in
  docker)
    command -v docker >/dev/null || { echo "ERROR: docker not found (or use VALHALLA_BUILDER=local)" >&2; exit 1; }
    ENGINE="$VALHALLA_IMAGE"
    ;;
  local)
    for bin in valhalla_build_config valhalla_build_tiles; do
      command -v "$bin" >/dev/null || { echo "ERROR: $bin not on PATH — pip install -r services/routing/requirements.txt" >&2; exit 1; }
    done
    INSTALLED="$(python3 -c 'from valhalla import __version__ as v; print(v)' 2>/dev/null || true)"
    if [[ "$INSTALLED" != "$VALHALLA_VERSION" ]]; then
      echo "ERROR: local pyvalhalla is '${INSTALLED:-not importable}' but VALHALLA_VERSION is $VALHALLA_VERSION" >&2
      echo "       (python3 on PATH must be the one pyvalhalla is installed into)" >&2
      exit 1
    fi
    ENGINE="pyvalhalla==$INSTALLED"
    ;;
  *)
    echo "ERROR: VALHALLA_BUILDER must be docker or local (got $BUILDER)" >&2
    exit 1
    ;;
esac

echo "==> Building Valhalla $VALHALLA_VERSION tiles ($BUILDER, $THREADS threads) for region $REGION from $(basename "$PBF") (snapshot $DATE, sha256 $SHA)"
mkdir -p "$OUT"
# Fresh build directory — never mix tiles from two extracts.
find "$OUT" -mindepth 1 -delete

case "$BUILDER" in
  docker)
    cp "$PBF" "$OUT/"
    docker run --rm \
      -v "$OUT:/custom_files" \
      -e serve_tiles=False \
      -e force_rebuild=True \
      -e build_admins=True \
      -e build_time_zones=False \
      -e build_elevation=False \
      -e build_tar=False \
      -e use_default_speeds_config=False \
      -e server_threads="$THREADS" \
      "$VALHALLA_IMAGE"
    CONFIG="$OUT/valhalla.json"
    ;;
  local)
    # Named valhalla.local.json (not valhalla.json) so the Docker server, if pointed at this
    # directory, generates its own config with container paths instead of reusing host paths.
    valhalla_build_config \
      --mjolnir-tile-dir "$OUT/valhalla_tiles" \
      --mjolnir-tile-extract "$OUT/valhalla_tiles.tar" \
      --mjolnir-timezone "" \
      --mjolnir-admin "" \
      --mjolnir-concurrency "$THREADS" \
      >"$OUT/valhalla.local.json"
    (cd "$OUT" && valhalla_build_tiles -c "$OUT/valhalla.local.json" "$PBF")
    CONFIG="$OUT/valhalla.local.json"
    ;;
esac

# Versioned service config overrides (e.g. max_alternates) — same for every build and builder.
python3 -I - "$CONFIG" "$OVERRIDES" <<'PYEOF'
import json, sys
cfg_path, ov_path = sys.argv[1], sys.argv[2]
cfg = json.load(open(cfg_path))
def merge(a, b):
    for k, v in b.items():
        if k.startswith("_"):
            continue
        a[k] = merge(a.get(k, {}), v) if isinstance(v, dict) else v
    return a
json.dump(merge(cfg, json.load(open(ov_path))), open(cfg_path, "w"), indent=2)
PYEOF

TILES_SHA="$(cd "$OUT/valhalla_tiles" && find . -type f -name '*.gph' | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -d' ' -f1)"
TILE_COUNT="$(find "$OUT/valhalla_tiles" -type f -name '*.gph' | wc -l)"
echo "==> $TILE_COUNT tiles, tilesSha256 $TILES_SHA"
if [[ -n "$EXPECTED_TILES_SHA" && "$TILES_SHA" != "$EXPECTED_TILES_SHA" ]]; then
  echo "ERROR: tiles are NOT identical to the expected build" >&2
  echo "  expected $EXPECTED_TILES_SHA" >&2
  echo "  actual   $TILES_SHA" >&2
  exit 1
fi

mkdir -p "$(dirname "$DATA_VERSION_FILE")"
cat >"$DATA_VERSION_FILE" <<JSON
{
  "region": "$REGION",
  "osmExtract": "$(basename "$PBF")",
  "osmExtractDate": "$DATE",
  "sha256": "$SHA",
  "tilesSha256": "$TILES_SHA",
  "tileCount": $TILE_COUNT,
  "valhallaVersion": "$VALHALLA_VERSION",
  "engine": "$ENGINE",
  "builder": "$BUILDER",
  "builtAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
JSON
echo "==> Done. Graph version $DATE ($REGION) recorded in $DATA_VERSION_FILE"
