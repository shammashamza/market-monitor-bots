-- Server trade manager schedule: every minute, no manual key paste needed.
create extension if not exists pg_cron;
create extension if not exists pg_net;
create table if not exists public.cron_config (
  id int primary key,
  secret text not null
);
alter table public.cron_config enable row level security;
insert into public.cron_config (id, secret)
values (1, gen_random_uuid()::text)
on conflict (id) do nothing;
select cron.unschedule('manage-trades') where exists
  (select 1 from cron.job where jobname='manage-trades');
do $$
declare s text;
begin
  select secret into s from public.cron_config where id=1;
  perform cron.schedule('manage-trades','* * * * *', format($cmd$
    select net.http_post(
      url := 'https://rlrmkukmrmrkyszhkvtw.supabase.co/functions/v1/manage-trades',
      headers := jsonb_build_object(
        'Content-Type','application/json',
        'x-cron-secret','%s'),
      body := '{}'::jsonb);
  $cmd$, s));
end $$;
select jobname, schedule, active from cron.job where jobname='manage-trades';
