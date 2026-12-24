-- When, on what and from where a partner's shiurim are played: plays by hour of
-- the day, by kind of device and by country, for the partner dashboard
-- (dafsync.com/partners/).
--
-- APPLIED TO PRODUCTION 2026-12-24. Rollback: 20261224150000_play_audience.down.sql
--
-- Why this exists: Mercaz Daf Yomi's dashboard (20261130100000_partner_dashboard)
-- showed how much was played and of which shiur. Moshe asked for three more
-- totals: at what hour, on what kind of device, and from which country.
--
-- What is kept, and what is not:
--   * shiur_plays gains two columns. `device` is one of seven kinds (iPhone,
--     Windows computer...) that the player works out for itself and sends.
--     `country` is the two letters the network in front of the database
--     (Cloudflare) writes on every request, read here from the request's
--     headers. The internet address it is worked out from is never read and
--     never kept, and nothing finer than the country is.
--   * Both sit on the play's own row, which is deleted after 90 days like the
--     rest of it. Two more tables of totals are kept:
--       shiur_play_hours   plays and seconds in each hour, per maggid
--       shiur_play_facets  plays and seconds per day, per maggid, by kind of
--                          device and by country
--   * A country is named in the totals only if at least three different
--     devices there played that maggid's shiurim in the calendar month.
--     Smaller ones are counted together as 'other', in the totals that are
--     kept and in what a partner is shown, so one listener in a country
--     cannot be picked out.
--   * Plays from before this migration have no device and no country; they
--     are counted as 'unknown'. Their hours are known (every play has always
--     had its starting time), so the hours go back to the first play.
--
-- Who can do what:
--   * record_play() takes one more thing, the kind of device. It replaces the
--     function of fifteen arguments; a page still sending fifteen is answered
--     by the new one.
--   * partner_audience() answers that partner's members and admins, exactly
--     as partner_report() does. The two tables are readable by admins only.

alter table public.shiur_plays
  add column if not exists device text
    check (device in ('iphone', 'ipad', 'android_phone', 'android_tablet', 'windows', 'mac', 'other'));
alter table public.shiur_plays
  add column if not exists country text check (country ~ '^[A-Z]{2}$');

create table if not exists public.shiur_play_hours (
  -- The hour the listening began in, on the clock (so any time zone can be read from it).
  hour    timestamptz not null,
  maggid  text    not null,
  plays   integer not null,
  seconds bigint  not null,
  primary key (hour, maggid)
);

create table if not exists public.shiur_play_facets (
  day     date    not null,
  maggid  text    not null,
  facet   text    not null check (facet in ('device', 'country')),
  -- A kind of device, or a country's two letters; 'unknown' where the play
  -- did not say, and for a country 'other' where too few devices played.
  value   text    not null,
  plays   integer not null,
  seconds bigint  not null,
  primary key (day, maggid, facet, value)
);

alter table public.shiur_play_hours  enable row level security;
alter table public.shiur_play_facets enable row level security;

revoke all on public.shiur_play_hours, public.shiur_play_facets from public, anon, authenticated;
grant select on public.shiur_play_hours, public.shiur_play_facets to authenticated;

drop policy if exists shiur_play_hours_admin_read on public.shiur_play_hours;
create policy shiur_play_hours_admin_read on public.shiur_play_hours
  for select to authenticated using (public.is_admin());
drop policy if exists shiur_play_facets_admin_read on public.shiur_play_facets;
create policy shiur_play_facets_admin_read on public.shiur_play_facets
  for select to authenticated using (public.is_admin());

-- The countries that may be named: for each calendar month from p_from's on,
-- and each maggid, the countries where at least three different devices
-- played. Read from the plays themselves, so only for months whose plays are
-- still kept.
create or replace function public.shiur_named_countries(p_from date)
returns table (month date, maggid text, country text)
language sql stable set search_path = public as $$
  select date_trunc('month', p.day)::date, p.maggid, p.country
    from public.shiur_plays p
   where p.day >= date_trunc('month', p_from)::date and p.country is not null and p.viewer is not null
   group by 1, 2, 3
  having count(distinct p.viewer) >= 3;
$$;

revoke all on function public.shiur_named_countries(date) from public, anon, authenticated;

-- record_play(), with the kind of device. Everything else is as it was in
-- 20261129200000_shiur_plays.sql: see there for what is checked and why.
--
--   * p_device is the player's own word for what it runs on. A word that is
--     not one of the seven kinds is dropped, not refused: the play still counts.
--   * The country is not sent by the page. It is the 'cf-ipcountry' header the
--     network writes on the request; XX (not known) and T1 (Tor) are dropped.
--   * Both are fixed by the first call, with what the play is of.
create or replace function public.record_play(
  p_id uuid,
  p_maggid text,
  p_tractate text,
  p_daf integer,
  p_language text,
  p_variant text,
  p_video_id text,
  p_kind text,
  p_source text,
  p_audio boolean,
  p_page text,
  p_seconds integer,
  p_furthest integer default null,
  p_duration integer default null,
  p_viewer text default null,
  p_device text default null
)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_row public.shiur_plays%rowtype;
  v_first integer;
  v_started timestamptz;
  v_duration integer := case when p_duration between 1 and 86400 then p_duration end;
  v_furthest integer := case when p_furthest between 0 and 86400 then p_furthest end;
  v_device text := case when p_device in ('iphone', 'ipad', 'android_phone', 'android_tablet', 'windows', 'mac', 'other')
                        then p_device end;
  v_country text;
begin
  if p_id is null
     or p_maggid is null or p_maggid !~ '^[a-z][a-z0-9-]{1,30}$'
     or not coalesce(public.shiur_play_tractate_ok(p_tractate), false)
     or p_daf is null or p_daf not between 2 and 200
     or p_language is null or p_language not in ('en', 'he')
     or p_variant is null or p_variant not in ('regular', 'chazarah')
     or p_video_id is null or p_video_id !~ '^[A-Za-z0-9_-]{1,40}$'
     or p_kind is null or p_kind not in ('recorded', 'live', 'live_replay')
     or p_source is null or p_source not in ('mdy', 'youtube', 'lakewood')
     or p_page is null or p_page not in ('player', 'browse', 'watch')
     or p_seconds is null or p_seconds not between 30 and 43200
     or (p_viewer is not null and p_viewer !~ '^[a-f0-9]{16,32}$')
  then
    raise exception 'not a play' using errcode = '22023';
  end if;
  if v_duration is not null and v_furthest is not null then v_furthest := least(v_furthest, v_duration); end if;

  select * into v_row from public.shiur_plays where id = p_id for update;
  if not found then
    v_first := least(p_seconds, 600);
    v_started := now() - make_interval(secs => v_first);
    v_country := upper(nullif(current_setting('request.headers', true), '')::json ->> 'cf-ipcountry');
    if v_country is null or v_country !~ '^[A-Z]{2}$' or v_country in ('XX', 'T1') then v_country := null; end if;
    insert into public.shiur_plays (id, started_at, updated_at, day, maggid, tractate, daf, language, variant,
        video_id, kind, source, audio, page, seconds, furthest_seconds, duration_seconds, viewer, device, country)
      values (p_id, v_started, now(), (v_started at time zone 'Asia/Jerusalem')::date, p_maggid, p_tractate, p_daf,
        p_language, p_variant, p_video_id, p_kind, p_source, coalesce(p_audio, false), p_page, v_first,
        v_furthest, v_duration, p_viewer, v_device, v_country)
      on conflict (id) do nothing;
    return;
  end if;

  if v_row.started_at < now() - interval '12 hours' then return; end if;
  update public.shiur_plays set
      seconds = greatest(seconds, least(p_seconds, extract(epoch from now() - started_at)::integer + 60)),
      furthest_seconds = case when v_furthest is null then furthest_seconds
                              else greatest(coalesce(furthest_seconds, 0), v_furthest) end,
      duration_seconds = coalesce(v_duration, duration_seconds),
      source = p_source,
      audio = coalesce(p_audio, false),
      updated_at = now()
    where id = p_id;
end $$;

-- One record_play() only: with two, a call that names fifteen things fits both
-- and the API answers neither.
drop function if exists public.record_play(uuid, text, text, integer, text, text, text, text, text, boolean, text, integer, integer, integer, text);

revoke all on function public.record_play(uuid, text, text, integer, text, text, text, text, text, boolean, text, integer, integer, integer, text, text) from public;
grant execute on function public.record_play(uuid, text, text, integer, text, text, text, text, text, boolean, text, integer, integer, integer, text, text) to anon, authenticated;

-- Works the hours and the facets out again from the plays, from p_from on
-- (so running it twice changes nothing). Countries are worked out again from
-- the first of p_from's month, because whether a country is named goes by the
-- whole month. Never reaches further back than 45 days: the month it begins
-- in must still have all its plays.
create or replace function public.roll_up_shiur_audience(p_from date)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_today date := (now() at time zone 'Asia/Jerusalem')::date;
  v_from date := greatest(p_from, v_today - 45);
  v_month date := date_trunc('month', v_from)::date;
begin
  delete from public.shiur_play_hours where hour >= (v_from::timestamp at time zone 'Asia/Jerusalem');
  insert into public.shiur_play_hours (hour, maggid, plays, seconds)
    select date_trunc('hour', started_at, 'UTC'), maggid, count(*), sum(seconds)
      from public.shiur_plays
     where day >= v_from
     group by 1, 2;

  delete from public.shiur_play_facets where facet = 'device' and day >= v_from;
  insert into public.shiur_play_facets (day, maggid, facet, value, plays, seconds)
    select day, maggid, 'device', coalesce(device, 'unknown'), count(*), sum(seconds)
      from public.shiur_plays
     where day >= v_from
     group by 1, 2, 4;

  delete from public.shiur_play_facets where facet = 'country' and day >= v_month;
  insert into public.shiur_play_facets (day, maggid, facet, value, plays, seconds)
    select p.day, p.maggid, 'country',
           case when p.country is null then 'unknown' when n.country is not null then p.country else 'other' end,
           count(*), sum(p.seconds)
      from public.shiur_plays p
      left join public.shiur_named_countries(v_month) n
        on n.month = date_trunc('month', p.day)::date and n.maggid = p.maggid and n.country = p.country
     where p.day >= v_month
     group by 1, 2, 4;
end $$;

revoke all on function public.roll_up_shiur_audience(date) from public, anon, authenticated;

-- roll_up_shiur_plays(), as in 20261129200000_shiur_plays.sql, with one line
-- more: the hours and facets are worked out too, before the old plays go.
create or replace function public.roll_up_shiur_plays()
returns void language plpgsql security definer set search_path = public as $$
declare
  v_today date := (now() at time zone 'Asia/Jerusalem')::date;
  v_from date := v_today - 3;
  v_week date := v_from - extract(dow from v_from)::integer;
  v_month date := date_trunc('month', v_from)::date;
begin
  delete from public.shiur_play_days where day >= v_from;
  insert into public.shiur_play_days (day, maggid, tractate, daf, language, variant, kind, source, audio, plays, seconds, finished)
    select day, maggid, tractate, daf, language, variant, kind, source, audio,
           count(*), sum(seconds),
           count(*) filter (where kind <> 'live' and duration_seconds > 0 and furthest_seconds >= duration_seconds * 0.9)
      from public.shiur_plays
     where day >= v_from
     group by day, maggid, tractate, daf, language, variant, kind, source, audio;

  delete from public.shiur_viewer_counts
   where (period = 'day' and starts >= v_from)
      or (period = 'week' and starts >= v_week)
      or (period = 'month' and starts >= v_month);
  insert into public.shiur_viewer_counts (period, starts, maggid, viewers)
    select 'day', day, maggid, count(distinct viewer)
      from public.shiur_plays where day >= v_from and viewer is not null
     group by day, maggid
    union all
    select 'week', day - extract(dow from day)::integer, maggid, count(distinct viewer)
      from public.shiur_plays where day >= v_week and viewer is not null
     group by 2, maggid
    union all
    select 'month', date_trunc('month', day)::date, maggid, count(distinct viewer)
      from public.shiur_plays where day >= v_month and viewer is not null
     group by 2, maggid;

  -- Each livestream played in those days, from all of its rows. The most
  -- watching at once: every row is a stretch from when it began to its last
  -- report; walk the beginnings (+1) and ends (-1) in order of time.
  delete from public.shiur_live_totals
   where video_id in (select video_id from public.shiur_plays where kind = 'live' and day >= v_from);
  insert into public.shiur_live_totals (video_id, day, maggid, tractate, daf, language, plays, seconds, peak_viewers, updated_at)
    select live.video_id, live.day, live.maggid, live.tractate, live.daf, live.language, live.plays, live.seconds,
           coalesce((select max(watching) from (
               select sum(step) over (order by at, step desc) as watching
                 from (select started_at as at, 1 as step from public.shiur_plays where kind = 'live' and video_id = live.video_id
                       union all
                       select greatest(updated_at, started_at + make_interval(secs => seconds)), -1
                         from public.shiur_plays where kind = 'live' and video_id = live.video_id) steps
             ) walked), 0),
           now()
      from (select video_id, min(day) as day, min(maggid) as maggid, min(tractate) as tractate, min(daf) as daf,
                   min(language) as language, count(*) as plays, sum(seconds) as seconds
              from public.shiur_plays
             where kind = 'live'
               and video_id in (select video_id from public.shiur_plays where kind = 'live' and day >= v_from)
             group by video_id) live;

  perform public.roll_up_shiur_audience(v_from);

  delete from public.shiur_plays where started_at < now() - interval '90 days';
end $$;

revoke all on function public.roll_up_shiur_plays() from public, anon, authenticated;

-- The plays there already are: their hours, and 'unknown' for the rest.
select public.roll_up_shiur_audience(date '2000-01-01');

-- When, on what and from where a partner's shiurim were played in a stretch
-- of days: the dashboard's three totals in one answer, beside partner_report().
--
--   * The same callers as partner_report(): that partner's members, and admins.
--   * The days are days in Jerusalem, as everywhere. The hours of the day are
--     told in p_tz, the time zone of whoever is looking (a zone the database
--     does not know is answered in Jerusalem's).
--   * As in partner_report(), the last few days are read from the plays and
--     the days before from the totals, so the numbers here add up to the
--     numbers there.
--   * A country appears by name only where shiur_named_countries() names it;
--     the rest are 'other'.
create or replace function public.partner_audience(
  p_partner text,
  p_from date,
  p_to date,
  p_tz text default 'Asia/Jerusalem'
)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_maggidim text[] := public.partner_maggidim(p_partner);
  v_today date := (now() at time zone 'Asia/Jerusalem')::date;
  v_fresh date := v_today - 3;
  v_tz text := 'Asia/Jerusalem';
  v_result jsonb;
begin
  if auth.uid() is null or not (public.is_admin() or coalesce(public.my_partner() = p_partner, false)) then
    raise exception 'not a partner' using errcode = '42501';
  end if;
  if v_maggidim is null or p_from is null or p_to is null or p_to < p_from or p_to - p_from > 1100 then
    raise exception 'not a report' using errcode = '22023';
  end if;
  if p_tz is not null and char_length(p_tz) <= 64 and p_tz ~ '^[A-Za-z0-9_+/-]+$' then
    begin
      perform now() at time zone p_tz;
      v_tz := p_tz;
    exception when others then
      v_tz := 'Asia/Jerusalem';
    end;
  end if;

  with hours as (
    select extract(hour from h.hour at time zone v_tz)::integer as hour, h.plays, h.seconds
      from public.shiur_play_hours h
     where h.maggid = any (v_maggidim)
       and h.hour >= (p_from::timestamp at time zone 'Asia/Jerusalem')
       and h.hour < (least(p_to + 1, v_fresh)::timestamp at time zone 'Asia/Jerusalem')
    union all
    select extract(hour from p.started_at at time zone v_tz)::integer, 1, p.seconds
      from public.shiur_plays p
     where p.maggid = any (v_maggidim) and p.day between p_from and p_to and p.day >= v_fresh
  ),
  facets as (
    select f.facet, f.value, f.plays, f.seconds
      from public.shiur_play_facets f
     where f.maggid = any (v_maggidim) and f.day between p_from and p_to and f.day < v_fresh
    union all
    select 'device', coalesce(p.device, 'unknown'), 1, p.seconds
      from public.shiur_plays p
     where p.maggid = any (v_maggidim) and p.day between p_from and p_to and p.day >= v_fresh
    union all
    select 'country',
           case when p.country is null then 'unknown' when n.country is not null then p.country else 'other' end,
           1, p.seconds
      from public.shiur_plays p
      left join public.shiur_named_countries(v_fresh) n
        on n.month = date_trunc('month', p.day)::date and n.maggid = p.maggid and n.country = p.country
     where p.maggid = any (v_maggidim) and p.day between p_from and p_to and p.day >= v_fresh
  )
  select jsonb_build_object(
    'partner', p_partner,
    'from', p_from,
    'to', p_to,
    'tz', v_tz,
    -- The first day a device or a country was written on a play.
    'since', least(
      (select min(day) from public.shiur_play_facets where maggid = any (v_maggidim) and value <> 'unknown'),
      (select min(day) from public.shiur_plays
        where maggid = any (v_maggidim) and (device is not null or country is not null))),
    'hours', coalesce((select jsonb_agg(jsonb_build_object('hour', hour, 'plays', plays, 'seconds', seconds) order by hour)
        from (select hour, sum(plays) as plays, sum(seconds) as seconds from hours group by hour) h), '[]'::jsonb),
    'devices', coalesce((select jsonb_object_agg(value, jsonb_build_object('plays', plays, 'seconds', seconds))
        from (select value, sum(plays) as plays, sum(seconds) as seconds
                from facets where facet = 'device' group by value) d), '{}'::jsonb),
    'countries', coalesce((select jsonb_agg(jsonb_build_object('country', value, 'plays', plays, 'seconds', seconds)
          -- The named countries first, the most played at the top.
          order by (value in ('other', 'unknown')), plays desc, value)
        from (select value, sum(plays) as plays, sum(seconds) as seconds
                from facets where facet = 'country' group by value) c), '[]'::jsonb)
  ) into v_result;
  return v_result;
end $$;

revoke all on function public.partner_audience(text, date, date, text) from public, anon;
grant execute on function public.partner_audience(text, date, date, text) to authenticated;

comment on column public.shiur_plays.device is
  'The kind of device the play was on (one of seven), as the player said. Null before 20261224150000 and where it did not say.';
comment on column public.shiur_plays.country is
  'The country the request came from: the two letters the network in front of the database writes on it. No address is read or kept.';
comment on table public.shiur_play_hours is
  'Plays and seconds in each hour per maggid, worked out hourly from shiur_plays by roll_up_shiur_audience().';
comment on table public.shiur_play_facets is
  'Plays and seconds per day per maggid by kind of device and by country, worked out hourly from shiur_plays. A country with fewer than three devices in the month is ''other''.';
comment on function public.partner_audience(text, date, date, text) is
  'The partner dashboard''s plays by hour of the day, kind of device and country for a stretch of days. Callable by that partner''s members and by admins.';
