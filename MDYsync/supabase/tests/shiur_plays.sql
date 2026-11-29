-- Tests for the play counter (migration 20261129200000_shiur_plays).
--
-- Every write below goes through record_play() as `anon` or `authenticated`,
-- the way PostgREST connects. Runs after rls_authorization.sql in run-tests.sh
-- and uses the dafsync_test helpers that file creates (attempt, read_as, check).

\set ON_ERROR_STOP on

\set reader '''11111111-1111-4111-8111-111111111111'''
\set admin  '''44444444-4444-4444-8444-444444444444'''

-- A play of MDY's English shiur on Menachot 25, from MDY's server, 30 seconds in.
\set play1 '''aaaaaaaa-0000-4000-8000-000000000001'''
select dafsync_test.check('a visitor who is not signed in can record a play',
  dafsync_test.attempt('anon', null, $$select public.record_play('aaaaaaaa-0000-4000-8000-000000000001',
    'stefansky', 'Menachot', 25, 'en', 'regular', 'abcdefghijk', 'recorded', 'mdy', false, 'player', 30, 31, 3600, 'aaaaaaaaaaaaaaaa')$$),
  'OK');
select dafsync_test.check('the row holds what was sent',
  (select concat_ws('|', maggid, tractate, daf, language, variant, video_id, kind, source, audio, page, seconds, furthest_seconds, duration_seconds, viewer)
     from public.shiur_plays where id = :play1),
  'stefansky|Menachot|25|en|regular|abcdefghijk|recorded|mdy|f|player|30|31|3600|aaaaaaaaaaaaaaaa');
select dafsync_test.check('its day is the day in Jerusalem the listening began',
  (select (day = ((now() - interval '30 seconds') at time zone 'Asia/Jerusalem')::date)::text from public.shiur_plays where id = :play1), 'true');
select dafsync_test.check('it began when the listening did, 30 seconds before the report',
  (select (started_at between now() - interval '40 seconds' and now() - interval '25 seconds')::text from public.shiur_plays where id = :play1), 'true');

-- A signed-in reader's play is not tied to the account: there is nowhere to put it.
select dafsync_test.check('a signed-in reader can record a play',
  dafsync_test.attempt('authenticated', :reader, $$select public.record_play('aaaaaaaa-0000-4000-8000-000000000002',
    'stefansky', 'Menachot', 25, 'he', 'chazarah', 'abcdefghijk', 'recorded', 'youtube', false, 'browse', 45)$$),
  'OK');
select dafsync_test.check('no column of a play could hold an account',
  (select count(*)::text from information_schema.columns
    where table_schema = 'public' and table_name = 'shiur_plays' and (data_type = 'uuid' and column_name <> 'id' or column_name ~ 'user|email|ip')),
  '0');

-- Nobody but an admin reads anything back.
select dafsync_test.check('anon cannot read the plays',
  dafsync_test.read_as('anon', null, 'select count(*)::text from public.shiur_plays'), 'ERROR:42501');
select dafsync_test.check('a signed-in reader sees no plays',
  dafsync_test.read_as('authenticated', :reader, 'select count(*)::text from public.shiur_plays'), '0');
select dafsync_test.check('a signed-in reader sees no daily totals',
  dafsync_test.read_as('authenticated', :reader, 'select count(*)::text from public.shiur_play_days'), '0');
select dafsync_test.check('an admin sees the plays',
  dafsync_test.read_as('authenticated', :admin, 'select count(*)::text from public.shiur_plays'), '2');
select dafsync_test.check('nobody can write a play row directly (anon)',
  dafsync_test.attempt('anon', null, $$insert into public.shiur_plays (id, day, maggid, tractate, daf, language, variant, video_id, kind, source, page, seconds)
    values (gen_random_uuid(), current_date, 'stefansky', 'Menachot', 25, 'en', 'regular', 'abcdefghijk', 'recorded', 'mdy', 'player', 99999)$$),
  '42501');
select dafsync_test.check('nobody can write a play row directly (admin)',
  dafsync_test.attempt('authenticated', :admin, $$update public.shiur_plays set seconds = 99999$$), '42501');
select dafsync_test.check('nobody can write the totals directly',
  dafsync_test.attempt('authenticated', :reader, $$insert into public.shiur_play_days values (current_date, 'stefansky', 'Menachot', 25, 'en', 'regular', 'recorded', 'mdy', false, 1000000, 1, 0)$$),
  '42501');
select dafsync_test.check('the roll-up cannot be run through the API (anon)',
  dafsync_test.attempt('anon', null, 'select public.roll_up_shiur_plays()'), '42501');
select dafsync_test.check('the roll-up cannot be run through the API (signed in)',
  dafsync_test.attempt('authenticated', :admin, 'select public.roll_up_shiur_plays()'), '42501');

-- What is not a play is refused.
select dafsync_test.check('under 30 seconds is not a play',
  dafsync_test.attempt('anon', null, $$select public.record_play(gen_random_uuid(), 'stefansky', 'Menachot', 25, 'en', 'regular', 'abcdefghijk', 'recorded', 'mdy', false, 'player', 29)$$), '22023');
select dafsync_test.check('a masechta that does not exist is refused',
  dafsync_test.attempt('anon', null, $$select public.record_play(gen_random_uuid(), 'stefansky', 'Buy Cheap Watches', 25, 'en', 'regular', 'abcdefghijk', 'recorded', 'mdy', false, 'player', 30)$$), '22023');
select dafsync_test.check('a daf that does not exist is refused',
  dafsync_test.attempt('anon', null, $$select public.record_play(gen_random_uuid(), 'stefansky', 'Menachot', 1, 'en', 'regular', 'abcdefghijk', 'recorded', 'mdy', false, 'player', 30)$$), '22023');
select dafsync_test.check('a maggid that is not a plain id is refused',
  dafsync_test.attempt('anon', null, $$select public.record_play(gen_random_uuid(), '<script>', 'Menachot', 25, 'en', 'regular', 'abcdefghijk', 'recorded', 'mdy', false, 'player', 30)$$), '22023');
select dafsync_test.check('a video id that is not one is refused',
  dafsync_test.attempt('anon', null, $$select public.record_play(gen_random_uuid(), 'stefansky', 'Menachot', 25, 'en', 'regular', 'not a video id!', 'recorded', 'mdy', false, 'player', 30)$$), '22023');
select dafsync_test.check('an unknown kind is refused',
  dafsync_test.attempt('anon', null, $$select public.record_play(gen_random_uuid(), 'stefansky', 'Menachot', 25, 'en', 'regular', 'abcdefghijk', 'premiere', 'mdy', false, 'player', 30)$$), '22023');
select dafsync_test.check('an unknown source is refused',
  dafsync_test.attempt('anon', null, $$select public.record_play(gen_random_uuid(), 'stefansky', 'Menachot', 25, 'en', 'regular', 'abcdefghijk', 'recorded', 'vimeo', false, 'player', 30)$$), '22023');
select dafsync_test.check('a viewer number that is not one is refused',
  dafsync_test.attempt('anon', null, $$select public.record_play(gen_random_uuid(), 'stefansky', 'Menachot', 25, 'en', 'regular', 'abcdefghijk', 'recorded', 'mdy', false, 'player', 30, null, null, 'moshe@example.test')$$), '22023');
select dafsync_test.check('a missing field is refused',
  dafsync_test.attempt('anon', null, $$select public.record_play(gen_random_uuid(), 'stefansky', 'Menachot', 25, null, 'regular', 'abcdefghijk', 'recorded', 'mdy', false, 'player', 30)$$), '22023');
select dafsync_test.check('nothing refused was kept',
  (select count(*)::text from public.shiur_plays), '2');

-- The seconds listened cannot run ahead of the clock.
select dafsync_test.check('a first report of hours is held to ten minutes',
  dafsync_test.attempt('anon', null, $$select public.record_play('aaaaaaaa-0000-4000-8000-000000000003',
    'stefansky', 'Menachot', 26, 'en', 'regular', 'abcdefghijk', 'recorded', 'mdy', false, 'player', 40000)$$), 'OK');
select dafsync_test.check('... ten minutes',
  (select seconds::text from public.shiur_plays where id = 'aaaaaaaa-0000-4000-8000-000000000003'), '600');
select dafsync_test.attempt('anon', null, $$select public.record_play('aaaaaaaa-0000-4000-8000-000000000001',
    'stefansky', 'Menachot', 25, 'en', 'regular', 'abcdefghijk', 'recorded', 'mdy', false, 'player', 5000, 2000, 3600)$$);
select dafsync_test.check('a later report cannot claim more than the time that has passed (plus a minute)',
  (select (seconds between 85 and 100)::text from public.shiur_plays where id = :play1), 'true');
select dafsync_test.check('... while how far it got is kept',
  (select furthest_seconds::text from public.shiur_plays where id = :play1), '2000');

-- Ten minutes later: the same device tops its row up.
update public.shiur_plays set started_at = started_at - interval '10 minutes' where id = :play1;
select dafsync_test.attempt('anon', null, $$select public.record_play('aaaaaaaa-0000-4000-8000-000000000001',
    'bornstein', 'Chullin', 99, 'he', 'chazarah', 'zzzzzzzzzzz', 'live', 'youtube', true, 'watch', 400, 900, 3600)$$);
select dafsync_test.check('a later report moves the seconds, and where it plays from',
  (select concat_ws('|', seconds, source, audio) from public.shiur_plays where id = :play1), '400|youtube|t');
select dafsync_test.check('... but never what the play is of',
  (select concat_ws('|', maggid, tractate, daf, language, variant, video_id, kind, page) from public.shiur_plays where id = :play1),
  'stefansky|Menachot|25|en|regular|abcdefghijk|recorded|player');
select dafsync_test.check('... and how far it got never goes back',
  (select furthest_seconds::text from public.shiur_plays where id = :play1), '2000');
select dafsync_test.attempt('anon', null, $$select public.record_play('aaaaaaaa-0000-4000-8000-000000000001',
    'stefansky', 'Menachot', 25, 'en', 'regular', 'abcdefghijk', 'recorded', 'mdy', false, 'player', 300, 950, 3600)$$);
select dafsync_test.check('the seconds never go back either',
  (select seconds::text from public.shiur_plays where id = :play1), '400');
select dafsync_test.check('there is still one row for that play',
  (select count(*)::text from public.shiur_plays where id = :play1), '1');

-- Twelve hours on, the row is closed.
update public.shiur_plays set started_at = now() - interval '13 hours' where id = 'aaaaaaaa-0000-4000-8000-000000000002';
select dafsync_test.attempt('anon', null, $$select public.record_play('aaaaaaaa-0000-4000-8000-000000000002',
    'stefansky', 'Menachot', 25, 'he', 'chazarah', 'abcdefghijk', 'recorded', 'youtube', false, 'browse', 40000)$$);
select dafsync_test.check('a row takes no reports twelve hours after it began',
  (select seconds::text from public.shiur_plays where id = 'aaaaaaaa-0000-4000-8000-000000000002'), '45');

-- ---------------------------------------------------------------------------
-- The totals. A known set of rows, written as the database owner.
-- ---------------------------------------------------------------------------
delete from public.shiur_plays;
-- Noon yesterday in Jerusalem: inside the days the roll-up works out again, and never near midnight.
\set noon '((date_trunc(''day'', now() at time zone ''Asia/Jerusalem'') - interval ''12 hours'') at time zone ''Asia/Jerusalem'')'
\set yesterday '((now() at time zone ''Asia/Jerusalem'')::date - 1)'
insert into public.shiur_plays (id, started_at, updated_at, day, maggid, tractate, daf, language, variant, video_id, kind, source, audio, page, seconds, furthest_seconds, duration_seconds, viewer)
select gen_random_uuid(), t.started, t.started + make_interval(secs => t.seconds), (t.started at time zone 'Asia/Jerusalem')::date,
       t.maggid, 'Menachot', t.daf, 'en', 'regular', t.video, t.kind, t.source, false, 'player', t.seconds, t.furthest, t.duration, t.viewer
from (values
  -- Yesterday: three plays of MDY's daf 25 from MDY's server (two finished), one from YouTube.
  (:noon, 'stefansky', 25, 'recvideo001', 'recorded', 'mdy',     1000, 3500, 3600, 'aaaaaaaaaaaaaaa1'),
  (:noon, 'stefansky', 25, 'recvideo001', 'recorded', 'mdy',     2000, 3300, 3600, 'aaaaaaaaaaaaaaa2'),
  (:noon, 'stefansky', 25, 'recvideo001', 'recorded', 'mdy',       60,  100, 3600, 'aaaaaaaaaaaaaaa1'),
  (:noon, 'stefansky', 25, 'recvideo001', 'recorded', 'youtube',  500,  600, 3600, null),
  -- Yesterday: a livestream of daf 26. Three devices, two of them at the same time.
  (:noon + interval '1 hour',                      'stefansky', 26, 'livevideo01', 'live', 'youtube', 600, null, null, 'aaaaaaaaaaaaaaa1'),
  (:noon + interval '1 hour' + interval '5 minutes', 'stefansky', 26, 'livevideo01', 'live', 'youtube', 600, null, null, 'aaaaaaaaaaaaaaa3'),
  (:noon + interval '1 hour' + interval '30 minutes','stefansky', 26, 'livevideo01', 'live', 'youtube', 300, null, null, 'aaaaaaaaaaaaaaa4'),
  -- Yesterday: another maggid.
  (:noon, 'bornstein', 25, 'L123',        'recorded', 'lakewood', 700,  800, 3000, 'aaaaaaaaaaaaaaa1'),
  -- 100 days ago: too old to keep.
  (now() - interval '100 days', 'stefansky', 20, 'recvideo000', 'recorded', 'mdy',     900,  900, 3600, 'aaaaaaaaaaaaaaa9')
) as t(started, maggid, daf, video, kind, source, seconds, furthest, duration, viewer);

-- Totals from an earlier run, for a day whose rows are long gone: they stay.
insert into public.shiur_play_days values (current_date - 200, 'stefansky', 'Menachot', 2, 'en', 'regular', 'recorded', 'mdy', false, 7, 7000, 3);

select public.roll_up_shiur_plays();
select public.roll_up_shiur_plays();   -- twice: the second run changes nothing

select dafsync_test.check('plays, seconds and finished plays per shiur, per source',
  (select string_agg(concat_ws('|', maggid, daf, kind, source, plays, seconds, finished), ' ' order by maggid, daf, kind, source)
     from public.shiur_play_days where day = :yesterday),
  'bornstein|25|recorded|lakewood|1|700|0 stefansky|25|recorded|mdy|3|3060|2 stefansky|25|recorded|youtube|1|500|0 stefansky|26|live|youtube|3|1500|0');
select dafsync_test.check('totals of days already rolled up are left alone',
  (select concat_ws('|', plays, seconds, finished) from public.shiur_play_days where day = current_date - 200), '7|7000|3');
select dafsync_test.check('distinct devices per maggid for the month (a play with no device number is not counted)',
  (select string_agg(concat_ws('|', maggid, viewers), ' ' order by maggid)
     from public.shiur_viewer_counts where period = 'month' and starts = date_trunc('month', :yesterday)::date),
  'bornstein|1 stefansky|4');
select dafsync_test.check('distinct devices per maggid for the day',
  (select string_agg(concat_ws('|', maggid, viewers), ' ' order by maggid)
     from public.shiur_viewer_counts where period = 'day' and starts = :yesterday),
  'bornstein|1 stefansky|4');
select dafsync_test.check('a week begins on Sunday',
  (select string_agg(distinct extract(dow from starts)::text, ',') from public.shiur_viewer_counts where period = 'week'), '0');
select dafsync_test.check('the livestream: plays, seconds, and the most watching at once',
  (select concat_ws('|', maggid, tractate, daf, plays, seconds, peak_viewers) from public.shiur_live_totals where video_id = 'livevideo01'),
  'stefansky|Menachot|26|3|1500|2');
select dafsync_test.check('only livestreams are in the live totals',
  (select count(*)::text from public.shiur_live_totals), '1');
select dafsync_test.check('rows older than 90 days are deleted',
  (select count(*)::text from public.shiur_plays where started_at < now() - interval '90 days'), '0');
select dafsync_test.check('... and the rest are kept',
  (select count(*)::text from public.shiur_plays), '8');

-- The functions: who can call what.
select dafsync_test.check('anon can call record_play and nothing else of the counter',
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('record_play', 'roll_up_shiur_plays', 'shiur_play_tractate_ok') and has_function_privilege('anon', p.oid, 'execute')),
  'record_play');
select dafsync_test.check('so can a signed-in reader',
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('record_play', 'roll_up_shiur_plays', 'shiur_play_tractate_ok') and has_function_privilege('authenticated', p.oid, 'execute')),
  'record_play');

do $$ begin raise notice 'ALL PLAY COUNTER TESTS PASSED'; end $$;
