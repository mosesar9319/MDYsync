-- The partner dashboard: a maggid's publisher signs in to dafsync.com and sees
-- how many people learn their shiurim here (dafsync.com/partners/).
--
-- APPLIED TO PRODUCTION 2026-12-24. Rollback: 20261130100000_partner_dashboard.down.sql
--
-- Why this exists: Mercaz Daf Yomi asked for a login where their team can see
-- the views their shiurim get on DafSync. The play counter
-- (20261129200000_shiur_plays) keeps the numbers; this is who may read them,
-- and the one function their page reads them through.
--
-- Who is a partner:
--   * partner_members lists email addresses, each with the partner it belongs
--     to ('mdy'). An admin adds and removes them in the studio. An address can
--     be listed before its account exists: the access is there from the first
--     sign-in.
--   * The account's address is read from auth.users, which only Supabase's own
--     sign-in writes, and it has to be a confirmed one. Nobody can give
--     themselves access: not by editing their profile, and not by signing up
--     with an address they do not hold.
--
-- What a partner can read:
--   * partner_report(), and through it only the totals of their own maggid's
--     shiurim. Never a row of shiur_plays, never another maggid's numbers, and
--     nothing about who listened (the counter keeps nothing of the kind).
--   * An admin can read every partner's report.
--
-- How fresh the numbers are: the last few days are worked out from the plays
-- themselves, so the page is up to the minute; older days come from the daily
-- totals the hourly roll-up keeps (the plays themselves are deleted after 90
-- days).

create table if not exists public.partner_members (
  -- Kept in lower case, the way it is compared.
  email text primary key
    check (email = lower(btrim(email)) and char_length(email) <= 254
           and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  partner text not null check (partner in ('mdy')),
  added_at timestamptz not null default now(),
  added_by uuid default auth.uid()
);

alter table public.partner_members enable row level security;
revoke all on public.partner_members from public, anon, authenticated;
grant select, insert, delete on public.partner_members to authenticated;

drop policy if exists partner_members_admin_read on public.partner_members;
create policy partner_members_admin_read on public.partner_members
  for select to authenticated using (public.is_admin());
drop policy if exists partner_members_admin_add on public.partner_members;
create policy partner_members_admin_add on public.partner_members
  for insert to authenticated with check (public.is_admin());
drop policy if exists partner_members_admin_remove on public.partner_members;
create policy partner_members_admin_remove on public.partner_members
  for delete to authenticated using (public.is_admin());

-- Whose shiurim a partner sees. Mercaz Daf Yomi's are R' Eli Stefansky's
-- (shared/maggidim.mjs; tests/functions/partner-dashboard.test.mjs checks the
-- maggid exists). Null for a partner that does not exist.
create or replace function public.partner_maggidim(p_partner text)
returns text[] language sql immutable set search_path = public as $$
  select case p_partner when 'mdy' then array['stefansky'] end;
$$;
revoke all on function public.partner_maggidim(text) from public, anon, authenticated;

-- The partner the signed-in account belongs to, or null.
create or replace function public.my_partner()
returns text language sql stable security definer set search_path = public as $$
  select m.partner
    from auth.users u
    join public.partner_members m on m.email = lower(btrim(u.email))
   where u.id = auth.uid()
     and u.email_confirmed_at is not null;
$$;
revoke all on function public.my_partner() from public, anon;
grant execute on function public.my_partner() to authenticated;

-- Everything the dashboard shows for one partner and one stretch of days
-- (days in Jerusalem, both ends included), as one JSON value:
--
--   totals, previous   plays, seconds, finished, recorded_plays, devices for the
--                      stretch and for the stretch of the same length before it
--   days               plays and seconds for each day that had any
--   splits             the same by kind, language, variant, source and audio
--   shiurim            one row per shiur (maggid, masechta, daf, language, variant)
--   live               one row per livestream that began in the stretch
--   now                devices listening this minute, and each stream on the air
--   first_day          the first day there are numbers for at all
--
-- `finished` counts plays that reached the last tenth of a recording;
-- `recorded_plays` is what to divide it by (a livestream has no end to reach).
-- `devices` is null for a stretch that begins more than 90 days ago: distinct
-- devices are counted from the plays themselves, which are kept that long.
create or replace function public.partner_report(p_partner text, p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_maggidim text[] := public.partner_maggidim(p_partner);
  v_today date := (now() at time zone 'Asia/Jerusalem')::date;
  -- From this day on the daily totals may still be moving: read the plays.
  v_fresh date := v_today - 3;
  v_kept date := v_today - 89;
  v_length integer;
  v_prev_from date;
  v_prev_to date;
  v_result jsonb;
begin
  if auth.uid() is null or not (public.is_admin() or coalesce(public.my_partner() = p_partner, false)) then
    raise exception 'not a partner' using errcode = '42501';
  end if;
  if v_maggidim is null or p_from is null or p_to is null or p_to < p_from or p_to - p_from > 1100 then
    raise exception 'not a report' using errcode = '22023';
  end if;
  v_length := p_to - p_from + 1;
  v_prev_to := p_from - 1;
  v_prev_from := p_from - v_length;

  with days as (
    select day, maggid, tractate, daf, language, variant, kind, source, audio, plays, seconds, finished
      from public.shiur_play_days
     where maggid = any (v_maggidim) and day between v_prev_from and p_to and day < v_fresh
    union all
    select day, maggid, tractate, daf, language, variant, kind, source, audio,
           count(*)::integer, sum(seconds)::bigint,
           (count(*) filter (where kind <> 'live' and duration_seconds > 0 and furthest_seconds >= duration_seconds * 0.9))::integer
      from public.shiur_plays
     where maggid = any (v_maggidim) and day between v_prev_from and p_to and day >= v_fresh
     group by day, maggid, tractate, daf, language, variant, kind, source, audio
  ),
  mine as (select * from days where day >= p_from),
  before as (select * from days where day < p_from),
  -- Each livestream, from the plays while they are kept and the roll-up's totals after.
  fresh_live as (
    select video_id, min(day) as day, min(maggid) as maggid, min(tractate) as tractate, min(daf) as daf,
           min(language) as language, count(*)::integer as plays, sum(seconds)::bigint as seconds
      from public.shiur_plays
     where kind = 'live' and maggid = any (v_maggidim)
       and video_id in (select video_id from public.shiur_plays
                         where kind = 'live' and maggid = any (v_maggidim) and day >= v_fresh)
     group by video_id
  ),
  live as (
    select f.video_id, f.day, f.maggid, f.tractate, f.daf, f.language, f.plays, f.seconds,
           coalesce((select max(watching) from (
               select sum(step) over (order by at, step desc) as watching
                 from (select started_at as at, 1 as step from public.shiur_plays where kind = 'live' and video_id = f.video_id
                       union all
                       select greatest(updated_at, started_at + make_interval(secs => seconds)), -1
                         from public.shiur_plays where kind = 'live' and video_id = f.video_id) steps
             ) walked), 0)::integer as peak_viewers
      from fresh_live f
    union all
    select t.video_id, t.day, t.maggid, t.tractate, t.daf, t.language, t.plays, t.seconds, t.peak_viewers
      from public.shiur_live_totals t
     where t.maggid = any (v_maggidim) and t.video_id not in (select video_id from fresh_live)
  ),
  listening as (
    select video_id, kind, tractate, daf, language, coalesce(viewer, id::text) as device
      from public.shiur_plays
     where maggid = any (v_maggidim) and updated_at > now() - interval '2 minutes'
  )
  select jsonb_build_object(
    'partner', p_partner,
    'from', p_from,
    'to', p_to,
    'today', v_today,
    'first_day', least(
      (select min(day) from public.shiur_play_days where maggid = any (v_maggidim)),
      (select min(day) from public.shiur_plays where maggid = any (v_maggidim))),
    'totals', (select jsonb_build_object(
        'plays', coalesce(sum(plays), 0),
        'seconds', coalesce(sum(seconds), 0),
        'finished', coalesce(sum(finished), 0),
        'recorded_plays', coalesce(sum(plays) filter (where kind <> 'live'), 0),
        'devices', case when p_from >= v_kept then (
            select count(distinct viewer) from public.shiur_plays
             where maggid = any (v_maggidim) and day between p_from and p_to) end)
      from mine),
    'previous', (select jsonb_build_object(
        'from', v_prev_from,
        'to', v_prev_to,
        'plays', coalesce(sum(plays), 0),
        'seconds', coalesce(sum(seconds), 0),
        'finished', coalesce(sum(finished), 0),
        'recorded_plays', coalesce(sum(plays) filter (where kind <> 'live'), 0),
        'devices', case when v_prev_from >= v_kept then (
            select count(distinct viewer) from public.shiur_plays
             where maggid = any (v_maggidim) and day between v_prev_from and v_prev_to) end)
      from before),
    'days', coalesce((select jsonb_agg(jsonb_build_object('day', day, 'plays', plays, 'seconds', seconds) order by day)
        from (select day, sum(plays) as plays, sum(seconds) as seconds from mine group by day) d), '[]'::jsonb),
    'splits', jsonb_build_object(
      'kind', coalesce((select jsonb_object_agg(k, jsonb_build_object('plays', plays, 'seconds', seconds))
          from (select kind as k, sum(plays) as plays, sum(seconds) as seconds from mine group by kind) s), '{}'::jsonb),
      'language', coalesce((select jsonb_object_agg(k, jsonb_build_object('plays', plays, 'seconds', seconds))
          from (select language as k, sum(plays) as plays, sum(seconds) as seconds from mine group by language) s), '{}'::jsonb),
      'variant', coalesce((select jsonb_object_agg(k, jsonb_build_object('plays', plays, 'seconds', seconds))
          from (select variant as k, sum(plays) as plays, sum(seconds) as seconds from mine group by variant) s), '{}'::jsonb),
      'source', coalesce((select jsonb_object_agg(k, jsonb_build_object('plays', plays, 'seconds', seconds))
          from (select source as k, sum(plays) as plays, sum(seconds) as seconds from mine group by source) s), '{}'::jsonb),
      'audio', coalesce((select jsonb_object_agg(k, jsonb_build_object('plays', plays, 'seconds', seconds))
          from (select case when audio then 'audio' else 'video' end as k, sum(plays) as plays, sum(seconds) as seconds
                  from mine group by 1) s), '{}'::jsonb)),
    'shiurim', coalesce((select jsonb_agg(jsonb_build_object(
          'maggid', maggid, 'tractate', tractate, 'daf', daf, 'language', language, 'variant', variant,
          'plays', plays, 'seconds', seconds, 'finished', finished, 'recorded_plays', recorded_plays)
          order by plays desc, tractate, daf, language, variant)
        from (select maggid, tractate, daf, language, variant, sum(plays) as plays, sum(seconds) as seconds,
                     sum(finished) as finished, coalesce(sum(plays) filter (where kind <> 'live'), 0) as recorded_plays
                from mine group by maggid, tractate, daf, language, variant) s), '[]'::jsonb),
    'live', coalesce((select jsonb_agg(jsonb_build_object(
          'video_id', video_id, 'day', day, 'maggid', maggid, 'tractate', tractate, 'daf', daf, 'language', language,
          'plays', plays, 'seconds', seconds, 'peak_viewers', peak_viewers)
          order by day desc, video_id)
        from live where day between p_from and p_to), '[]'::jsonb),
    'now', jsonb_build_object(
      'listening', (select count(distinct device) from listening),
      'live', coalesce((select jsonb_agg(jsonb_build_object(
            'video_id', video_id, 'tractate', tractate, 'daf', daf, 'language', language, 'watching', watching)
            order by watching desc, video_id)
          from (select video_id, min(tractate) as tractate, min(daf) as daf, min(language) as language,
                       count(distinct device) as watching
                  from listening where kind = 'live' group by video_id) w), '[]'::jsonb))
  ) into v_result;
  return v_result;
end $$;

revoke all on function public.partner_report(text, date, date) from public, anon;
grant execute on function public.partner_report(text, date, date) to authenticated;

comment on table public.partner_members is
  'Email addresses that may read a partner''s report (partner_report). Added and removed by admins in the studio; an address can be listed before its account exists.';
comment on function public.my_partner() is
  'The partner the signed-in account belongs to (its confirmed address is listed in partner_members), or null.';
comment on function public.partner_report(text, date, date) is
  'The partner dashboard''s numbers for a stretch of days: totals of the partner''s own maggid''s shiurim only. Callable by that partner''s members and by admins.';
