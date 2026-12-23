-- Run manage-trades every minute. Replace SERVICE_ROLE_KEY before running.
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.unschedule('manage-trades') where exists
  (select 1 from cron.job where jobname='manage-trades');
select cron.schedule('manage-trades','* * * * *', $$
  select net.http_post(
    url := 'https://rlrmkukmrmrkyszhkvtw.supabase.co/functions/v1/manage-trades',
    headers := jsonb_build_object(
      'Content-Type','application/json',
      'Authorization','Bearer SERVICE_ROLE_KEY'),
    body := '{}'::jsonb);
$$);
