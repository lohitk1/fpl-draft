#!/usr/bin/env python3
"""Fetch Fantasy Football Pundit's FPL points predictor and store it in data/pundit/.

The page embeds every player's projection (all upcoming GWs) as JSON, so no browser is needed.
  predicted_points        = points if the player STARTS ("assume starting" toggle ON)
  predicted_points_start  = predicted_points * start probability (toggle OFF, the site's default view)
These are standard FPL points, NOT this league's draft scoring. Use as a relative ranking only.
Output: data/pundit/gw<first>_<date>/gw<N>.csv per gameweek.
Usage: ./pundit.py [first_gw] [n_gameweeks]   (default: upcoming GW, 5 gameweeks)
"""
import csv, json, re, sys, urllib.request, datetime, pathlib

URL = "https://www.fantasyfootballpundit.com/fpl-points-predictor/"
OUT = pathlib.Path(__file__).parent / "data" / "pundit"


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    return urllib.request.urlopen(req, timeout=30).read().decode()


def parse(html):
    s = html.replace('\\"', '"').replace("\\\\", "\\")
    rows, dec, pos = [], json.JSONDecoder(), 0
    while True:
        i = s.find('{"gw":', pos)
        if i < 0:
            break
        try:
            obj, end = dec.raw_decode(s, i)
        except ValueError:
            pos = i + 1
            continue
        if "predicted_points" in obj:
            rows.append(obj)
        pos = end
    return rows


def build(rows, gw, by_code):
    out, seen = [], {}
    for r in rows:
        if r["gw"] != gw:
            continue
        key = r["player_code"]
        if key in seen:  # double gameweek: add the second fixture
            seen[key]["pts_if_starts"] += float(r["predicted_points"])
            seen[key]["pts_weighted"] += float(r["predicted_points_start"])
            seen[key]["opponent"] += "+" + r["opponent_abbr"] + ("(H)" if r["is_home"] else "(A)")
            seen[key]["fixtures"] += r["fixture_count"]
            continue
        seen[key] = d = {
            "draft_id": by_code.get(key, ""), "code": key, "name": r["web_name"],
            "team": r["team_short"], "pos": r["position"], "price": r["price"],
            "owned_pct": r["selected_by_percent"],
            "pts_if_starts": float(r["predicted_points"]),
            "pts_weighted": float(r["predicted_points_start"]),
            "start_pct": r["start_pct"] or "", "fixtures": r["fixture_count"],
            "opponent": r["opponent_abbr"] + ("(H)" if r["is_home"] else "(A)"),
            "fdr": r["difficulty"], "source": r["source"],
        }
        out.append(d)
    out.sort(key=lambda d: -d["pts_if_starts"])
    return out


def main():
    rows = parse(get(URL))
    gws = sorted({r["gw"] for r in rows})
    first = int(sys.argv[1]) if len(sys.argv) > 1 else gws[0]
    n = int(sys.argv[2]) if len(sys.argv) > 2 else 5
    boot = json.loads(get("https://draft.premierleague.com/api/bootstrap-static"))
    by_code = {e["code"]: e["id"] for e in boot["elements"]}
    # one folder per run, named by the upcoming GW and today's date, so reruns never overwrite old analyses
    snap = OUT / f"gw{first}_{datetime.date.today().isoformat()}"
    snap.mkdir(parents=True, exist_ok=True)
    for gw in [g for g in gws if g >= first][:n]:
        out = build(rows, gw, by_code)
        f = snap / f"gw{gw}.csv"
        with open(f, "w", newline="") as fh:
            w = csv.DictWriter(fh, fieldnames=list(out[0]))
            w.writeheader(); w.writerows(out)
        print(f"GW{gw}: {len(out)} players -> {f}")
    (snap / "all_horizons.json").write_text(json.dumps(
        {"fetched": datetime.datetime.utcnow().isoformat() + "Z", "rows": rows}))


if __name__ == "__main__":
    main()
