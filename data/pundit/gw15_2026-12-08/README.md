# GW15 analysis: Fantasy Football Pundit points predictor (fetched 2026-12-08)

Snapshot of https://www.fantasyfootballpundit.com/fpl-points-predictor/ (site label: "Updated for GW15, 5 December 2026"),
taken before the GW15 deadline (Sat 12 Dec 13:30 UK). One CSV per gameweek, GW15-GW19, 359 players each.

- `pts_if_starts` = site's "Assume starting" ON. `pts_weighted` = toggle OFF (that times start probability).
- Site's "Next N" totals = sum of the per-GW `pts_if_starts` (checked for Haaland and Cherki).
- Standard FPL points, NOT this league's scoring: use as a relative ranking.
- Not covered: injured players (site excludes them) and some fit ones (McBurnie, Tarkowski, Arrizabalaga, Bogle, Delap).
- GW18-19 rely more on estimates. `draft_id` joins to the draft API element id.
- `all_horizons.json` = raw site data through GW20.
