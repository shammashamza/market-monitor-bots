-- Web Push tables (exact schema; safe to re-run)
drop table if exists public.push_subscriptions cascade;
drop table if exists public.push_config cascade;
drop table if exists public.push_events cascade;

create table public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now()
);
alter table public.push_subscriptions enable row level security;
create policy "own push subs" on public.push_subscriptions
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

create table public.push_config (
  id int primary key check (id = 1),
  vapid_public text not null,
  vapid_private text not null
);
alter table public.push_config enable row level security;

create table public.push_events (
  key text primary key,
  created_at timestamptz not null default now()
);
alter table public.push_events enable row level security;
