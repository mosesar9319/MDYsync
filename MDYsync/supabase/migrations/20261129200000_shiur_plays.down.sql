-- Rollback for 20261129200000_shiur_plays.sql.
do $$
begin
  -- (A nested check: plpgsql plans the whole condition at once, and cron.job is not
  -- there to plan against where pg_cron is not installed.)
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    if exists (select 1 from cron.job where jobname = 'roll-up-shiur-plays') then
      perform cron.unschedule('roll-up-shiur-plays');
    end if;
  end if;
end $$;
drop function if exists public.roll_up_shiur_plays();
drop function if exists public.record_play(uuid, text, text, integer, text, text, text, text, text, boolean, text, integer, integer, integer, text);
drop function if exists public.shiur_play_tractate_ok(text);
drop table if exists public.shiur_live_totals;
drop table if exists public.shiur_viewer_counts;
drop table if exists public.shiur_play_days;
drop table if exists public.shiur_plays;
