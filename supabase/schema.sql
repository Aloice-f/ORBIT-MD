-- Run this once in your Supabase project: SQL Editor -> New query -> paste -> Run.
-- It stores the bot's encrypted-by-you login keys and settings so they survive restarts.
create table if not exists public.orbit_kv (
  id         text not null,
  key        text not null,
  value      text,
  updated_at timestamptz default now(),
  primary key (id, key)
);

-- Lock the table: only your secret service_role key (used by the bot) can read or write it.
alter table public.orbit_kv enable row level security;
