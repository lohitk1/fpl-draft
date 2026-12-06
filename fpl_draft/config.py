import os

# Defaults: our league. A friend's folder (friends/<name>/fpl) overrides these through environment variables.
LEAGUE_ID = int(os.environ.get("FPL_LEAGUE_ID", 49974))
MY_ENTRY_ID = int(os.environ.get("FPL_ENTRY_ID", 278651))          # Parado No Bailão (entry id, used for picks)
MY_LEAGUE_ENTRY = int(os.environ.get("FPL_LEAGUE_ENTRY", 281264))  # league-entry id (used for head-to-head matches)
