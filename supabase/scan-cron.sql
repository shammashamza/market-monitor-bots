-- Server scanner schedule: every minute (replaces broken bos-scan-1m).
select cron.unschedule('bos-scan-1m') where exists
  (select 1 from cron.job where jobname='bos-scan-1m');
select cron.unschedule('scan-setups') where exists
  (select 1 from cron.job where jobname='scan-setups');
do $$
declare s text;
begin
  select secret into s from public.cron_config where id=1;
  perform cron.schedule('scan-setups','* * * * *', format($cmd$
    select net.http_post(
      url := 'https://rlrmkukmrmrkyszhkvtw.supabase.co/functions/v1/scan-setups',
      headers := jsonb_build_object(
        'Content-Type','application/json',
        'apikey','eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJscm1rdWttcm1ya3lzemhrdnR3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTczNjMxMzcsImV4cCI6MjExMjkzOTEzN30.Kk53IUqijgEWDx248TCENcyEF3NWim_OSD-71zyhtqM',
        'Authorization','Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJscm1rdWttcm1ya3lzemhrdnR3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTczNjMxMzcsImV4cCI6MjExMjkzOTEzN30.Kk53IUqijgEWDx248TCENcyEF3NWim_OSD-71zyhtqM',
        'x-cron-secret','%s'),
      body := '{}'::jsonb);
  $cmd$, s));
end $$;
select jobname, schedule, active from cron.job order by jobname;
