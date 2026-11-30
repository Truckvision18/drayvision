"""Find height-differentiated corridors in an OSM extract, using the real engine as the judge.

Usage:
  python -I services/routing/scripts/find_corridors.py <extract.osm.pbf> <valhalla-url> <out.json> [max-candidates]

A "differentiated corridor" is a short trip across a road segment tagged with a low `maxheight`
where, on the real Valhalla graph:
  - a STANDARD truck (shorter than the limit) is routed THROUGH the segment, and
  - a TALL/HEAVY rig (taller than the limit) is routed AROUND it.
Each corridor found is recorded with its OSM evidence (way id, name, maxheight tag) and the
extract it came from, so the test that uses it is grounded in data, not in anyone's memory of
which tunnel is how tall. This is engine-behaviour evidence, NOT a verified safety record.
"""
import json
import math
import os
import re
import sys
import urllib.request

import osmium

# Rigs (SI). Standard: a 12' box truck. Tall/heavy: a 13'6" / 80,000 lb container rig.
STANDARD = {"height": float(os.environ.get("STANDARD_HEIGHT_M", "3.66")), "width": 2.59, "length": 10.0, "weight": 12.0, "axle_count": 2}
TALL = {"height": 4.11, "width": 2.59, "length": 21.03, "weight": 36.287, "axle_count": 5}
ROADS = {"motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential",
         "motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link"}
RANK = {"motorway": 0, "trunk": 1, "primary": 2, "secondary": 3, "tertiary": 4}


def parse_height(v: str):
    """maxheight → metres. Accepts '3.5', '3.5 m', "12'6\"", '12 ft 6 in'. None if unparseable."""
    v = v.strip().lower()
    m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*m?", v)
    if m:
        return float(m.group(1))
    m = re.fullmatch(r"(\d+)\s*(?:'|ft|feet)\s*(?:(\d+(?:\.\d+)?)\s*(?:\"|in|inch(?:es)?)?)?", v)
    if m:
        return (int(m.group(1)) * 12 + float(m.group(2) or 0)) * 0.0254
    return None


class Candidates(osmium.SimpleHandler):
    def __init__(self):
        super().__init__()
        self.found = []

    def way(self, w):
        hw = w.tags.get("highway")
        mh = w.tags.get("maxheight")
        if hw not in ROADS or not mh:
            return
        h = parse_height(mh)
        # Between the two rigs: a standard truck fits, the tall rig doesn't.
        if h is None or not (STANDARD["height"] + 0.05 <= h < TALL["height"]):
            return
        try:
            pts = [(n.lon, n.lat) for n in w.nodes]
        except osmium.InvalidLocationError:
            return
        if len(pts) < 2:
            return
        self.found.append({"way_id": w.id, "name": w.tags.get("name", ""), "highway": hw, "maxheight_tag": mh,
                           "maxheight_m": round(h, 3), "points": pts})


def offset(p, q, metres):
    """Point `metres` beyond p, continuing the direction q→p."""
    dx, dy = p[0] - q[0], p[1] - q[1]
    lat = math.radians(p[1])
    d = math.hypot(dx * math.cos(lat), dy) * 111_320 or 1
    k = metres / d
    return (p[0] + dx * k, p[1] + dy * k)


def route(url, a, b, truck):
    body = json.dumps({"locations": [{"lon": a[0], "lat": a[1]}, {"lon": b[0], "lat": b[1]}], "costing": "truck",
                       "costing_options": {"truck": truck}, "units": "kilometers"}).encode()
    req = urllib.request.Request(f"{url}/route", data=body, headers={"content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            trip = json.load(r)["trip"]
    except Exception:
        return None
    pts = []
    for leg in trip["legs"]:
        pts += decode(leg["shape"])
    return {"km": trip["summary"]["length"], "shape": pts}


def decode(s, precision=6):
    out, i, lat, lng, f = [], 0, 0, 0, 10 ** precision
    while i < len(s):
        for which in (0, 1):
            res = shift = 0
            while True:
                b = ord(s[i]) - 63
                i += 1
                res |= (b & 0x1F) << shift
                shift += 5
                if b < 0x20:
                    break
            d = ~(res >> 1) if res & 1 else res >> 1
            if which == 0:
                lat += d
            else:
                lng += d
        out.append((lng / f, lat / f))
    return out


def dist_m(p, line):
    lat = math.radians(p[1])
    best = float("inf")
    for (ax, ay), (bx, by) in zip(line, line[1:]):
        ax_, ay_ = (ax - p[0]) * math.cos(lat) * 111_320, (ay - p[1]) * 111_320
        bx_, by_ = (bx - p[0]) * math.cos(lat) * 111_320, (by - p[1]) * 111_320
        dx, dy = bx_ - ax_, by_ - ay_
        L = dx * dx + dy * dy
        t = 0 if L == 0 else max(0.0, min(1.0, -(ax_ * dx + ay_ * dy) / L))
        best = min(best, math.hypot(ax_ + t * dx, ay_ + t * dy))
    return best


def main():
    pbf, url, out = sys.argv[1], sys.argv[2], sys.argv[3]
    limit = int(sys.argv[4]) if len(sys.argv) > 4 else 300
    h = Candidates()
    h.apply_file(pbf, locations=True)
    cands = sorted(h.found, key=lambda c: (RANK.get(c["highway"], 9), -len(c["name"])))[:limit]
    corridors = []
    for c in cands:
        pts = c["points"]
        mid = pts[len(pts) // 2]
        origin, dest = offset(pts[0], pts[1], 250), offset(pts[-1], pts[-2], 250)
        std, tall = route(url, origin, dest, STANDARD), route(url, origin, dest, TALL)
        if not std or not tall:
            continue
        std_through = dist_m(mid, std["shape"]) < 15
        tall_through = dist_m(mid, tall["shape"]) < 15
        if std_through and not tall_through:
            corridors.append({
                "id": f"way-{c['way_id']}",
                "evidence": {k: c[k] for k in ("way_id", "name", "highway", "maxheight_tag", "maxheight_m")},
                "restricted_point": {"lng": mid[0], "lat": mid[1]},
                "origin": {"lng": origin[0], "lat": origin[1]},
                "destination": {"lng": dest[0], "lat": dest[1]},
                "standard_km": std["km"],
                "tall_km": tall["km"],
            })
    json.dump({"source": pbf.rsplit("/", 1)[-1], "standard_rig": STANDARD, "tall_rig": TALL, "candidates_checked": len(cands),
               "corridors": corridors}, open(out, "w"), indent=2)
    print(f"{len(cands)} low-clearance candidates checked, {len(corridors)} differentiated corridors → {out}")


if __name__ == "__main__":
    main()
