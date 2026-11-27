# FPL Draft helper
`./fpl.py weekly` — standings, best XI, waiver targets and fixture swings for league 49974.

## Alerts
Discord alerts (reminders, kickoffs, live points, injury news, waiver results) run on Supabase:
an Edge Function in `supabase/functions/notify/`, scheduled by `supabase/migrations/002_schedule.sql`.
`notify.py` is the local version. Don't run it while the Supabase schedule is on, or alerts arrive twice.
