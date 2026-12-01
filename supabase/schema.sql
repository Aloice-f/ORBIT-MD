-- Run this once in Supabase: SQL Editor -> New query -> paste -> Run.
create table if not exists public.orbit_kv (
  id         text        not null,            -- the WhatsApp number of the bot
  key        text        not null,            -- 'auth' (login keys) or 'settings'
  value      text        not null,
  updated_at timestamptz not null default now(),
  primary key (id, key)
);

-- Lock the table: only the service_role key (used by the bot) can read or write it.
-- The public "anon" key gets no access, so nobody can download your login keys.
alter table public.orbit_kv enable row level security;
revoke all on public.orbit_kv from anon, authenticated;
