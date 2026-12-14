#!/usr/bin/env bash
# Produce the dated regional OSM extract the routing graph is built from (Phase 4).
#
#   services/routing/fetch-extract.sh <YYYY-MM-DD> [region=nynj-metro]
#
# 1. downloads each source extract for that date (Geofabrik dated files, e.g. new-york-261101.osm.pbf)
#    and verifies it against Geofabrik's published .md5
# 2. merges the sources and clips them to the region bbox (osmium, complete ways)
# 3. writes extracts/<region>-<YYYY-MM-DD>.osm.pbf (git-ignored data) and
#    manifests/<region>-<YYYY-MM-DD>.json (input + output checksums — committed, the build's provenance)
#
# Same date → same inputs (checked by md5) → same clipped extract (checked by sha256 against an
# existing manifest, if one is present). The output is then fed to build-tiles.sh.
# Needs: curl, osmium-tool (apt install osmium-tool), python3.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATE="${1:?usage: fetch-extract.sh <YYYY-MM-DD> [region]}"
REGION="${2:-nynj-metro}"
REGION_FILE="${REGION_FILE:-$HERE/regions/$REGION.json}"
OUT_DIR="${EXTRACTS_DIR:-$HERE/extracts}"
DL_DIR="$OUT_DIR/downloads"

[[ "$DATE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || { echo "ERROR: date must be YYYY-MM-DD" >&2; exit 1; }
[[ -f "$REGION_FILE" ]] || { echo "ERROR: unknown region $REGION (no $REGION_FILE)" >&2; exit 1; }
command -v osmium >/dev/null || { echo "ERROR: osmium not found — apt install osmium-tool" >&2; exit 1; }
YYMMDD="${DATE:2:2}${DATE:5:2}${DATE:8:2}"
mkdir -p "$DL_DIR"

read_region() { python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); print(eval(sys.argv[2], {"r": r}))' "$REGION_FILE" "$1"; }
BBOX="$(read_region '",".join(str(r["bbox"][k]) for k in ("west","south","east","north"))')"
mapfile -t SOURCES < <(read_region '"\n".join(s["name"]+" "+s["url"] for s in r["sources"])')

INPUTS=()
INPUT_JSON="["
for line in "${SOURCES[@]}"; do
  name="${line%% *}"
  url="${line#* }"
  url="${url//\{yymmdd\}/$YYMMDD}"
  file="$DL_DIR/$(basename "$url")"
  if [[ ! -f "$file" ]]; then
    echo "==> downloading $url"
    curl -fSL --retry 3 -o "$file.part" "$url"
    mv "$file.part" "$file"
  fi
  curl -fsSL --retry 3 -o "$file.md5" "$url.md5"
  want="$(cut -d' ' -f1 "$file.md5")"
  got="$(md5sum "$file" | cut -d' ' -f1)"
  [[ "$want" == "$got" ]] || { echo "ERROR: md5 mismatch for $file (want $want, got $got)" >&2; exit 1; }
  sha="$(sha256sum "$file" | cut -d' ' -f1)"
  echo "    ok: $(basename "$file") md5 $got"
  INPUTS+=("$file")
  INPUT_JSON+="{\"name\":\"$name\",\"url\":\"$url\",\"md5\":\"$got\",\"sha256\":\"$sha\"},"
done
INPUT_JSON="${INPUT_JSON%,}]"

OUT="$OUT_DIR/$REGION-$DATE.osm.pbf"
MANIFEST_DIR="${MANIFESTS_DIR:-$HERE/manifests}"
mkdir -p "$MANIFEST_DIR"
MANIFEST="$MANIFEST_DIR/$REGION-$DATE.json"
TMP="$OUT_DIR/.$REGION-$DATE.merged.osm.pbf"
echo "==> merging ${#INPUTS[@]} sources and clipping to $BBOX"
osmium merge --overwrite --no-progress -o "$TMP" "${INPUTS[@]}"
# --fsync off, fixed generator string: keep the output byte-stable for the same inputs.
osmium extract --overwrite --no-progress --strategy complete_ways --bbox "$BBOX" \
  --output-header "generator=drayvision-fetch-extract" -o "$OUT" "$TMP"
rm -f "$TMP"
OUT_SHA="$(sha256sum "$OUT" | cut -d' ' -f1)"

if [[ -f "$MANIFEST" ]]; then
  prev="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["sha256"])' "$MANIFEST")"
  if [[ "$prev" != "$OUT_SHA" ]]; then
    echo "ERROR: rebuilt $OUT differs from the recorded manifest (sha256 $prev → $OUT_SHA)." >&2
    echo "       Same date must give the same extract — investigate before using it." >&2
    exit 1
  fi
  echo "==> reproduced: sha256 matches the existing manifest"
fi

cat >"$MANIFEST" <<JSON
{
  "region": "$REGION",
  "extract_date": "$DATE",
  "bbox": "$BBOX",
  "inputs": $INPUT_JSON,
  "osmium": "$(osmium --version | head -1)",
  "file": "$(basename "$OUT")",
  "sha256": "$OUT_SHA",
  "bytes": $(stat -c %s "$OUT")
}
JSON
echo "==> $OUT"
echo "    sha256 $OUT_SHA"
echo "    next: services/routing/build-tiles.sh $OUT $OUT_SHA"
