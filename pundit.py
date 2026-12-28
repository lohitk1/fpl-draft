#!/usr/bin/env python3
"""Fetch Fantasy Football Pundit data for the upcoming gameweek(s) and store it in data/pundit/.

Output: data/pundit/gw<first>_<date>/
  gw<N>.csv         points predictor, one file per gameweek:
                      pts_if_starts = points if the player STARTS (site's "assume starting" ON)
                      pts_weighted  = pts_if_starts * start probability (toggle OFF, the site's default view)
  clean_sheets.csv  clean sheet % per team and fixture (cs_source says where the site got it, e.g. "odds")
  lineups.csv       predicted line-ups (starting 11 + potential starters) with start % and FPL injury news
  lineups_fplcopilot.csv  second opinion: FPL Copilot's predicted XI + bench with expected minutes (xmins) and xPts
  lineups_starting11.csv  third opinion: starting11.com crowd-picked XI per club (often only a handful of fans: check fans)
  lineups_sportsmole.csv  fourth opinion: Sports Mole "possible starting lineup" from its match previews
  lineups_consensus.csv   every player named in any predicted XI, with one column per source and a vote count
  fdr.csv           official FPL fixture difficulty (1-5, lower = easier), from the FPL API, not Pundit
  squad.csv         the user's squad for the first gameweek, combining all of the above
Points are standard FPL, NOT this league's draft scoring. Use as a relative ranking only.
Usage: ./pundit.py [first_gw] [n_gameweeks]   (default: upcoming GW, 5 gameweeks)
"""
import csv, html, json, re, sys, unicodedata, urllib.request, datetime, pathlib

from fpl_draft import api, league

SITE = "https://www.fantasyfootballpundit.com/"
URL = SITE + "fpl-points-predictor/"
CS_URL = SITE + "premier-league-clean-sheet-odds/"
LINEUP_URL = SITE + "fantasy-premier-league-team-news/"
COPILOT_URL = "https://fplcopilot.com/predicted-lineups"
S11_URL = "https://starting11.com/{}/predicted-xi.md"
S11_CLUBS = {"arsenal": "ARS", "aston-villa": "AVL", "bournemouth": "BOU", "brentford": "BRE", "brighton": "BHA",
             "chelsea": "CHE", "coventry": "COV", "crystal-palace": "CRY", "everton": "EVE", "fulham": "FUL",
             "hull-city": "HUL", "ipswich": "IPS", "leeds": "LEE", "liverpool": "LIV", "manchester-city": "MCI",
             "manchester-united": "MUN", "newcastle": "NEW", "nottingham-forest": "NFO", "sunderland": "SUN",
             "tottenham": "TOT"}
SM_INDEX = "https://www.sportsmole.co.uk/football/premier-league/"
SM_ALIASES = {"man utd": "MUN", "man united": "MUN", "manchester united": "MUN", "man city": "MCI", "manchester city": "MCI",
              "spurs": "TOT", "tottenham hotspur": "TOT", "nottm forest": "NFO", "nottingham forest": "NFO",
              "hull city": "HUL", "ipswich town": "IPS", "leeds united": "LEE", "newcastle united": "NEW",
              "coventry city": "COV", "brighton & hove albion": "BHA", "brighton and hove albion": "BHA",
              "crystal palace": "CRY", "aston villa": "AVL", "west ham united": "WHU"}
OUT = pathlib.Path(__file__).parent / "data" / "pundit"


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    return urllib.request.urlopen(req, timeout=30).read().decode()


def embedded(page, start, key):
    """JSON objects beginning with `start` and containing `key`, from the page's embedded data."""
    s = page.replace('\\"', '"').replace("\\\\", "\\")
    rows, dec, pos = [], json.JSONDecoder(), 0
    while True:
        i = s.find(start, pos)
        if i < 0:
            return rows
        try:
            obj, end = dec.raw_decode(s, i)
        except ValueError:
            pos = i + 1
            continue
        if key in obj:
            rows.append(obj)
        pos = end


def parse(page):
    return embedded(page, '{"gw":', "predicted_points")


def clean_sheets(page, first, last):
    """(rows for clean_sheets.csv, {site team name: short code})"""
    teams = embedded(page, '{"team_code":', "cells")
    out = [{"gw": c["gw"], "team": t["team_short"], "opponent": c["opponent_short"] + ("(H)" if c["is_home"] else "(A)"),
            "cs_pct": round(100 * float(c["cs_prob"]), 1), "cs_source": c["cs_source"]}
           for t in teams for c in t["cells"] if first <= c["gw"] <= last and c["cs_prob"] is not None]
    out.sort(key=lambda r: (r["gw"], -r["cs_pct"]))
    return out, {t["team_name"]: t["team_short"] for t in teams}


def plain(name):
    name = name.translate({ord("ø"): "o", ord("Ø"): "O", ord("ł"): "l", ord("Ł"): "L", ord("đ"): "d", ord("ı"): "i", ord("ß"): "ss"})
    name = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode()
    return " ".join(re.sub(r"[^a-z]", " ", name.lower()).split())


def find_player(full, short, players):
    """Match a site name to one of a team's draft players; None if missing or ambiguous."""
    words = set(plain(full).split())
    tests = [
        lambda e: plain(e["first_name"] + " " + e["second_name"]) == plain(full),
        lambda e: plain(e["web_name"]) in (plain(short), plain(full)),
        lambda e: words <= set(plain(e["first_name"] + " " + e["second_name"]).split()),
        lambda e: plain(e["web_name"]).split()[-1] in words,
    ]
    for test in tests:
        hits = [e for e in players if test(e)]
        if len(hits) == 1:
            return hits[0]
    return None


def lineups(page, names, boot):
    """Predicted line-up rows for lineups.csv."""
    team_ids = {t["short_name"]: t["id"] for t in boot["teams"]}
    out = []
    for table in re.findall(r"<table.*?</table>", page, re.S):
        cap = re.search(r"<caption>(.*?) (predicted starting 11|potential starters)</caption>", table)
        if not cap:
            continue
        team = names[html.unescape(cap[1])]
        squad = [e for e in boot["elements"] if e["team"] == team_ids[team]]
        for tr in re.findall(r"<tr>(.*?)</tr>", table, re.S):
            cells = [re.sub(r"<!--.*?-->", "", c) for c in re.findall(r"<td.*?>(.*?)</td>", tr, re.S)]
            if not cells:
                continue
            spans = re.findall(r">([^<>]+)<", cells[0])
            full, short = html.unescape(spans[0]), html.unescape(spans[-1])
            pos, mins, pct = (re.sub(r"<[^>]+>", "", c).strip() for c in cells[1:4])
            e = find_player(full, short, squad)
            out.append({"team": team, "section": "XI" if cap[2].startswith("predicted") else "potential",
                        "name": full, "pos": pos, "last_gw_mins": mins, "start_pct": pct.rstrip("%"),
                        "draft_id": e["id"] if e else "", "status": e["status"] if e else "",
                        "news": e["news"] if e else ""})
    return out


def copilot_lineups(page, boot):
    """FPL Copilot predicted XI/bench (embedded JSON): name, expected minutes and its own xPts per player."""
    team_ids = {t["short_name"]: t["id"] for t in boot["teams"]}
    data = embedded(page, '{"lineups":{"gw"', "lineups")[0]["lineups"]
    out = []
    for t in data["teams"]:
        squad = [e for e in boot["elements"] if e["team"] == team_ids[t["team"]]]
        for section in ("xi", "bench"):
            for p in t[section]:
                e = find_player(p["name"], p["name"], squad)
                out.append({"gw": data["gw"], "team": t["team"], "section": section.upper(), "formation": t["formation"],
                            "opponent": " + ".join(t["opponents"]), "name": p["name"], "pos": p["position"],
                            "xmins": round(p["xmins"]), "xpts": p["xpts"],
                            "draft_id": e["id"] if e else "", "status": e["status"] if e else "",
                            "news": e["news"] if e else ""})
    return out


def starting11(boot):
    """starting11.com crowd XI per club (its markdown endpoint). Few fans vote, so `fans` matters."""
    team_ids = {t["short_name"]: t["id"] for t in boot["teams"]}
    out = []
    for slug, team in S11_CLUBS.items():
        try:
            md = get(S11_URL.format(slug))
        except Exception as ex:
            print(f"starting11 {slug}: {ex}")
            continue
        formation = (re.search(r"Formation: (\S+)", md) or [0, ""])[1]
        fans = (re.search(r"from (\d+) (?:fan )?predictions", md) or [0, ""])[1]
        opp = (re.search(r"predicted lineup vs (.+)", md) or [0, ""])[1].strip()
        squad = [e for e in boot["elements"] if e["team"] == team_ids[team]]
        for pos, name in re.findall(r"^\d+\. (\w+): (.+)$", md, re.M):
            name = re.sub(r"\s*\((?:doubtful|suspended|injured|out)\)$", "", re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", name))
            e = find_player(name, name, squad)
            out.append({"team": team, "opponent": opp, "formation": formation, "fans": fans, "name": name.strip(),
                        "pos": pos, "draft_id": e["id"] if e else "", "status": e["status"] if e else "",
                        "news": e["news"] if e else ""})
    return out


def sportsmole(boot):
    """Sports Mole 'possible starting lineup' lines from this gameweek's Premier League match previews."""
    team_ids = {t["short_name"]: t["id"] for t in boot["teams"]}
    names = dict(SM_ALIASES)
    names.update({t["name"].lower(): t["short_name"] for t in boot["teams"]})
    names.update({t["short_name"].lower(): t["short_name"] for t in boot["teams"]})
    index = get("https://www.sportsmole.co.uk/football/premier-league/")
    links = sorted(set(re.findall(r'href="(/football/[^"]*/preview/[^"]*team-news-lineups_\d+\.html)"', index)))
    out, seen = [], set()
    for link in links:
        try:
            page = get("https://www.sportsmole.co.uk" + link)
        except Exception as ex:
            print(f"sportsmole {link}: {ex}")
            continue
        if not re.search(rf"Premier League\s*</span>\s*<span[^>]*>Gameweek\s*{GW_NOW}\s*<", page):
            continue
        text = re.sub(r"<[^>]+>", "\n", re.sub(r"<(script|style).*?</\1>", "", page, flags=re.S))
        text = html.unescape(text.replace("&nbsp;", " "))
        for team_name, line in re.findall(r"\n\s*([A-Za-z&' ]+?) possible starting lineup:\s*\n\s*([^\n]+)", text):
            team = names.get(team_name.strip().lower())
            if not team or team in seen:
                if not team:
                    print(f"sportsmole: unknown team {team_name!r}")
                continue
            seen.add(team)
            squad = [e for e in boot["elements"] if e["team"] == team_ids[team]]
            for group, chunk in enumerate(line.split(";")):
                for name in (n.strip() for n in chunk.split(",") if n.strip()):
                    e = find_player(name, name, squad)
                    out.append({"team": team, "line": group, "name": name, "draft_id": e["id"] if e else "",
                                "status": e["status"] if e else "", "news": e["news"] if e else "",
                                "preview": link.rsplit("/", 1)[-1]})
    return out


def consensus(sources):
    """{source: rows} -> one row per player named in any predicted XI, one 0/1 column per source."""
    players = {}
    for src, rows in sources.items():
        for r in rows:
            if not r["draft_id"]:
                continue
            xi = (r.get("section") == "XI") if "section" in r else True
            d = players.setdefault(r["draft_id"], {"draft_id": r["draft_id"], "team": r["team"], "name": r["name"]})
            d[src] = int(xi) if xi or src not in d else d[src]
    out = []
    for d in players.values():
        for src in sources:
            d.setdefault(src, "")
        d["xi_votes"] = sum(d[s] == 1 for s in sources)
        out.append(d)
    out.sort(key=lambda d: (d["team"], -d["xi_votes"], d["name"]))
    return out


def official_fdr(boot, first, last):
    short = {t["id"]: t["short_name"] for t in boot["teams"]}
    out = []
    for f in api.fpl_fixtures():
        if f["event"] and first <= f["event"] <= last:
            for side, other, venue in (("h", "a", "H"), ("a", "h", "A")):
                out.append({"gw": f["event"], "team": short[f[f"team_{side}"]],
                            "opponent": f"{short[f[f'team_{other}']]}({venue})", "fdr": f[f"team_{side}_difficulty"]})
    out.sort(key=lambda r: (r["gw"], r["fdr"], r["team"]))
    return out


def squad(boot, points, cs, lines, fdr, gw, cop, votes):
    """One row per player in the user's squad for gameweek `gw`."""
    el = {e["id"]: e for e in boot["elements"]}
    short = {t["id"]: t["short_name"] for t in boot["teams"]}
    pos = {t["id"]: t["singular_name_short"] for t in boot["element_types"]}
    pts = {p["draft_id"]: p for p in points}
    line = {r["draft_id"]: r for r in lines}
    copy = {r["draft_id"]: r for r in cop}
    vote = {r["draft_id"]: r for r in votes}
    out = []
    for pid in league.my_squad_ids():
        e = el[pid]
        team = short[e["team"]]
        p, l, c = pts.get(pid, {}), line.get(pid, {}), copy.get(pid, {})
        out.append({
            "name": e["web_name"], "team": team, "pos": pos[e["element_type"]],
            "opponent": " + ".join(r["opponent"] for r in fdr if r["gw"] == gw and r["team"] == team),
            "pts_weighted": p.get("pts_weighted", ""), "pts_if_starts": p.get("pts_if_starts", ""),
            "start_pct": l.get("start_pct", ""), "lineup": l.get("section", "not listed"),
            "copilot": c.get("section", "not listed"), "copilot_xmins": c.get("xmins", ""),
            "starting11": vote.get(pid, {}).get("starting11", ""), "sportsmole": vote.get(pid, {}).get("sportsmole", ""),
            "xi_votes_of_4": vote.get(pid, {}).get("xi_votes", 0),
            "cs_pct": " + ".join(str(r["cs_pct"]) for r in cs if r["gw"] == gw and r["team"] == team),
            "fdr": " + ".join(str(r["fdr"]) for r in fdr if r["gw"] == gw and r["team"] == team),
            "news": e["news"],
        })
    order = ["GKP", "DEF", "MID", "FWD"]
    out.sort(key=lambda r: (order.index(r["pos"]), -(r["pts_weighted"] or 0)))
    return out


def write(path, rows):
    with open(path, "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=list(rows[0]))
        w.writeheader(); w.writerows(rows)
    print(f"{len(rows)} rows -> {path}")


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
            "pundit_fdr": r["difficulty"], "source": r["source"],
        }
        out.append(d)
    out.sort(key=lambda d: -d["pts_if_starts"])
    return out


GW_NOW = None


def main():
    global GW_NOW
    rows = parse(get(URL))
    gws = sorted({r["gw"] for r in rows})
    first = int(sys.argv[1]) if len(sys.argv) > 1 else gws[0]
    n = int(sys.argv[2]) if len(sys.argv) > 2 else 5
    boot = api.bootstrap()
    by_code = {e["code"]: e["id"] for e in boot["elements"]}
    # one folder per run, named by the upcoming GW and today's date, so reruns never overwrite old analyses
    snap = OUT / f"gw{first}_{datetime.date.today().isoformat()}"
    snap.mkdir(parents=True, exist_ok=True)
    wanted = [g for g in gws if g >= first][:n]
    GW_NOW = first
    points = {gw: build(rows, gw, by_code) for gw in wanted}
    for gw in wanted:
        write(snap / f"gw{gw}.csv", points[gw])
    cs, names = clean_sheets(get(CS_URL), first, wanted[-1])
    lines = lineups(get(LINEUP_URL), names, boot)
    fdr = official_fdr(boot, first, wanted[-1])
    write(snap / "clean_sheets.csv", cs)
    write(snap / "lineups.csv", lines)
    cop = copilot_lineups(get(COPILOT_URL), boot)
    write(snap / "lineups_fplcopilot.csv", cop)
    s11, sm = starting11(boot), sportsmole(boot)
    write(snap / "lineups_starting11.csv", s11)
    write(snap / "lineups_sportsmole.csv", sm)
    votes = consensus({"pundit": lines, "copilot": cop, "starting11": s11, "sportsmole": sm})
    write(snap / "lineups_consensus.csv", votes)
    write(snap / "fdr.csv", fdr)
    write(snap / "squad.csv", squad(boot, points[first], cs, lines, fdr, first, cop, votes))
    (snap / "all_horizons.json").write_text(json.dumps(
        {"fetched": datetime.datetime.utcnow().isoformat() + "Z", "rows": rows}))


if __name__ == "__main__":
    main()
