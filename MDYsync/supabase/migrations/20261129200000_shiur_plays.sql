-- The play counter: how many times each shiur is played on DafSync, and for how long.
--
-- APPLIED TO PRODUCTION 2026-11-29. Rollback: 20261129200000_shiur_plays.down.sql
--
-- Why this exists: DafSync counted nothing. A maggid's publisher (Mercaz Daf Yomi
-- asked first) could not be told how many people learn their shiurim here. The
-- player (play-counter.js) now reports a play once a visitor has listened for 30
-- seconds, and tops the same row up with how long it ran.
--
-- What is kept, and what is not:
--   * One row per viewing in shiur_plays: which shiur, where it played from, how
--     long it was listened to. No account, no IP address, no location -- a
--     signed-in reader's plays are not tied to their account (auth.uid() is never
--     read here).
--   * `viewer` is a random number the device makes for itself and replaces every
--     calendar month; it only lets distinct devices be counted.
--   * Rows are deleted after 90 days. Only the totals below are kept:
--       shiur_play_days      plays and seconds per day per shiur
--       shiur_viewer_counts  distinct devices per day / week / month per maggid
--       shiur_live_totals    each livestream: plays, seconds, most watching at once
--
-- Who can do what:
--   * anon and authenticated can call record_play() and nothing else. They can
--     read none of the four tables.
--   * Admins can read all four (the same shape as scan_events_admin_read).
--   * roll_up_shiur_plays() is run by the database's own scheduler (pg_cron) and
--     is callable by nobody through the API.
--
-- A day is a day in Jerusalem, where the shiur is given.

create table if not exists public.shiur_plays (
  -- Made by the device. Knowing it is what lets the same device top its row up,
  -- so it is never readable through the API.
  id uuid primary key,
  -- When the listening began (the first report arrives 30 seconds in).
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  day date not null,

  maggid   text    not null,
  tractate text    not null,
  daf      integer not null,
  language text    not null check (language in ('en', 'he')),
  variant  text    not null check (variant in ('regular', 'chazarah')),
  video_id text    not null,

  -- recorded: the edited shiur. live: a livestream while it is on the air.
  -- live_replay: a livestream's recording, played before the edited upload replaces it.
  kind   text not null check (kind in ('recorded', 'live', 'live_replay')),
  -- Where the sound came from: the maggid's own file server (mdy, lakewood) or YouTube.
  source text not null check (source in ('mdy', 'youtube', 'lakewood')),
  -- Listening to the mp3 rather than watching the video.
  audio  boolean not null default false,
  page   text not null check (page in ('player', 'browse', 'watch')),

  -- Seconds actually spent playing (by the clock on the wall, whatever the speed).
  seconds integer not null check (seconds >= 0),
  -- The furthest point of the recording reached, and its length.
  furthest_seconds integer,
  duration_seconds integer,

  viewer text
);

create index if not exists shiur_plays_day_idx on public.shiur_plays (day);
create index if not exists shiur_plays_started_at_idx on public.shiur_plays (started_at);
create index if not exists shiur_plays_live_video_idx on public.shiur_plays (video_id) where kind = 'live';

create table if not exists public.shiur_play_days (
  day      date    not null,
  maggid   text    not null,
  tractate text    not null,
  daf      integer not null,
  language text    not null,
  variant  text    not null,
  kind     text    not null,
  source   text    not null,
  audio    boolean not null,
  plays    integer not null,
  seconds  bigint  not null,
  -- Plays that got to the last tenth of the recording.
  finished integer not null,
  primary key (day, maggid, tractate, daf, language, variant, kind, source, audio)
);

create table if not exists public.shiur_viewer_counts (
  period  text not null check (period in ('day', 'week', 'month')),
  -- The day itself, the Sunday the week begins on, or the first of the month.
  starts  date not null,
  maggid  text not null,
  viewers integer not null,
  primary key (period, starts, maggid)
);

create table if not exists public.shiur_live_totals (
  video_id text primary key,
  day      date    not null,
  maggid   text    not null,
  tractate text    not null,
  daf      integer not null,
  language text    not null,
  plays    integer not null,
  seconds  bigint  not null,
  -- The most devices playing it at one moment.
  peak_viewers integer not null,
  updated_at timestamptz not null default now()
);

alter table public.shiur_plays         enable row level security;
alter table public.shiur_play_days     enable row level security;
alter table public.shiur_viewer_counts enable row level security;
alter table public.shiur_live_totals   enable row level security;

revoke all on public.shiur_plays, public.shiur_play_days, public.shiur_viewer_counts, public.shiur_live_totals
  from public, anon, authenticated;
grant select on public.shiur_plays, public.shiur_play_days, public.shiur_viewer_counts, public.shiur_live_totals
  to authenticated;

drop policy if exists shiur_plays_admin_read on public.shiur_plays;
create policy shiur_plays_admin_read on public.shiur_plays
  for select to authenticated using (public.is_admin());
drop policy if exists shiur_play_days_admin_read on public.shiur_play_days;
create policy shiur_play_days_admin_read on public.shiur_play_days
  for select to authenticated using (public.is_admin());
drop policy if exists shiur_viewer_counts_admin_read on public.shiur_viewer_counts;
create policy shiur_viewer_counts_admin_read on public.shiur_viewer_counts
  for select to authenticated using (public.is_admin());
drop policy if exists shiur_live_totals_admin_read on public.shiur_live_totals;
create policy shiur_live_totals_admin_read on public.shiur_live_totals
  for select to authenticated using (public.is_admin());

-- The masechtos of the Bavli by their Sefaria names, as shared/masechtos.mjs has
-- them (tests/functions/play-counter.test.mjs checks the two lists agree).
create or replace function public.shiur_play_tractate_ok(p_tractate text)
returns boolean language sql immutable set search_path = public as $$
  select p_tractate = any (array[
    'Berakhot', 'Shabbat', 'Eruvin', 'Pesachim', 'Yoma', 'Sukkah', 'Beitzah', 'Rosh Hashanah',
    'Taanit', 'Megillah', 'Moed Katan', 'Chagigah', 'Yevamot', 'Ketubot', 'Nedarim', 'Nazir',
    'Sotah', 'Gittin', 'Kiddushin', 'Bava Kamma', 'Bava Metzia', 'Bava Batra', 'Sanhedrin',
    'Makkot', 'Shevuot', 'Avodah Zarah', 'Horayot', 'Zevachim', 'Menachot', 'Chullin',
    'Bekhorot', 'Arakhin', 'Temurah', 'Keritot', 'Meilah', 'Niddah'
  ]);
$$;

-- The one way a play is written. The first call for an id (at 30 seconds or
-- more of listening) makes the row; later calls with the same id top it up.
--
-- Nothing a caller sends is trusted further than it can be checked:
--   * every field has to be a sensible value, or the call is refused (22023);
--   * a play cannot be reported before 30 seconds of listening;
--   * the seconds listened can never be more than the time that has really
--     passed since the row began (plus a minute's grace), and a first report is
--     held to ten minutes;
--   * what the play is OF (shiur, video, live or recorded) is fixed by the
--     first call -- later calls only move the counters and where it plays from;
--   * a row stops taking reports twelve hours after it began.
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
  p_viewer text default null
)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_row public.shiur_plays%rowtype;
  v_first integer;
  v_started timestamptz;
  v_duration integer := case when p_duration between 1 and 86400 then p_duration end;
  v_furthest integer := case when p_furthest between 0 and 86400 then p_furthest end;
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
    insert into public.shiur_plays (id, started_at, updated_at, day, maggid, tractate, daf, language, variant,
        video_id, kind, source, audio, page, seconds, furthest_seconds, duration_seconds, viewer)
      values (p_id, v_started, now(), (v_started at time zone 'Asia/Jerusalem')::date, p_maggid, p_tractate, p_daf,
        p_language, p_variant, p_video_id, p_kind, p_source, coalesce(p_audio, false), p_page, v_first,
        v_furthest, v_duration, p_viewer)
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

revoke all on function public.record_play(uuid, text, text, integer, text, text, text, text, text, boolean, text, integer, integer, integer, text) from public;
grant execute on function public.record_play(uuid, text, text, integer, text, text, text, text, text, boolean, text, integer, integer, integer, text) to anon, authenticated;
revoke all on function public.shiur_play_tractate_ok(text) from public, anon, authenticated;

-- Works the totals out again for the last few days from the rows themselves
-- (so running it twice changes nothing), then deletes rows older than 90 days.
-- Every period it rewrites still has all its rows: the longest is a month.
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

  delete from public.shiur_plays where started_at < now() - interval '90 days';
end $$;

revoke all on function public.roll_up_shiur_plays() from public, anon, authenticated;

-- Every hour, at 17 minutes past, by the database's own scheduler. (A local
-- test database has no pg_cron; the totals are then worked out by hand.)
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron with schema pg_catalog;
    perform cron.schedule('roll-up-shiur-plays', '17 * * * *', 'select public.roll_up_shiur_plays()');
  end if;
end $$;

comment on table public.shiur_plays is
  'One row per viewing of a shiur (30 seconds or more), written only through record_play(). No account, IP or location. Deleted after 90 days by roll_up_shiur_plays(). Readable only by admins.';
comment on table public.shiur_play_days is
  'Plays and seconds per day (Jerusalem) per shiur, worked out hourly from shiur_plays by roll_up_shiur_plays().';
comment on table public.shiur_viewer_counts is
  'Distinct devices per day / week / month per maggid, worked out hourly from shiur_plays.';
comment on table public.shiur_live_totals is
  'Each livestream: plays, seconds and the most devices watching at once, worked out hourly from shiur_plays.';
