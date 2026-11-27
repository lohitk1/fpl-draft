-- Storage for the notifier. Only the server-side (secret) key can read or write these tables.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

create table public.notify_state (
  id int primary key,
  state jsonb not null default '{}'::jsonb,
  locked_until timestamptz not null default 'epoch',
  updated_at timestamptz not null default now()
);
create table public.notify_config (key text primary key, value text not null);

alter table public.notify_state enable row level security;
alter table public.notify_config enable row level security;
revoke all on public.notify_state, public.notify_config from anon, authenticated;
grant select, insert, update, delete on public.notify_state, public.notify_config to service_role;

insert into public.notify_state (id) values (1);
-- random shared secret between the cron job and the function; generated here so it is never written down
insert into public.notify_config (key, value)
values ('token', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''));
