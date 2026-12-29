---
name: refetch-pundit
description: Refetch the latest Fantasy Football Pundit projections, clean sheet odds, predicted line-ups (plus FPL Copilot, starting11.com, Sports Mole) and fixture difficulty for the upcoming gameweek, then summarise the user's squad. Use when the user says Pundit has updated, or asks to refresh or refetch the projections or line-ups.
---

# Refetch Pundit data for the upcoming gameweek

1. From the repo root (`/home/lohitk/projects/fpl-draft`), delete the cache and check the game state:
   `rm -f .cache/*.json && curl -s https://draft.premierleague.com/api/game`
   `next_event` is the gameweek that will be fetched. Say if waivers are not processed yet.
2. Run `python3 pundit.py` (no `-I`; it uses `fpl_draft`). With no arguments it fetches the next gameweek and four more.
   It writes a new folder `data/pundit/gw<next>_<today>/`; a rerun on the same day overwrites that day's folder.
   Files: `gw<N>.csv` (pts_weighted = expected, pts_if_starts = if he starts), `clean_sheets.csv`, `lineups.csv` (Pundit),
   `lineups_fplcopilot.csv`, `lineups_starting11.csv`, `lineups_sportsmole.csv`, `lineups_consensus.csv`, `fdr.csv` (official FPL), `squad.csv`.
3. Check the output: every script line printed a row count, none printed an unknown-team or fetch error, and the point files have about 350 players.
   If a source failed or changed its page layout, fix `pundit.py` rather than skipping it.
4. Compare with the previous snapshot folder (the newest older `gw*` folder). Report what actually changed, with counts, for points, start %,
   Pundit line-ups and clean sheet odds. If a part is identical to the earlier fetch (for example clean sheets), say so; do not claim it updated.
5. Show the user's squad from `squad.csv`: opponent, expected, if starts, start %, clean sheet %, FDR, and how many of the 4 line-up sources
   have him in the XI. Flag injuries from `news`, players who are not listed anywhere, and squad changes since the last snapshot.
   Sports Mole only covers clubs whose preview is out, so a blank is "no preview", not "benched".
6. Verify any player-specific claim by the player's team as well as name (there are two Timbers: Jurriën at ARS, Quinten at CRY).
7. Commit and push the new folder (and any script changes) to master, then give the deadline from `bootstrap-static` events.
   Do not stage `picker.py`.

Standard FPL points from Pundit are not this league's scoring; use them to rank players, not as exact scores.
