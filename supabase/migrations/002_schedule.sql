-- Checked every minute inside the database; the function is only called when something is due.
select cron.schedule('fpl-notify', '* * * * *', $$
  select net.http_post(
    url := 'https://muvzregicinlvwiautsx.supabase.co/functions/v1/notify',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-notify-key', (select value from public.notify_config where key = 'token')),
    body := '{}'::jsonb,
    timeout_milliseconds := 90000)
  from public.notify_state s
  where s.id = 1
    and (extract(epoch from now()) >= coalesce((s.state->>'_next')::numeric, 0) - 30
         or jsonb_array_length(coalesce(s.state->'outbox', '[]'::jsonb)) > 0)
$$);

-- keep the cron and request history from growing without limit
select cron.schedule('fpl-notify-cleanup', '17 9 * * *',
  $$ delete from cron.job_run_details where end_time < now() - interval '3 days' $$);
