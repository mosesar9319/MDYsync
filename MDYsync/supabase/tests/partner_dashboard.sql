-- Tests for the partner dashboard (migration 20261130100000_partner_dashboard).
--
-- Who may read a partner's report, that it holds that partner's numbers and no
-- one else's, and that the numbers are right. Runs after shiur_plays.sql in
-- run-tests.sh and uses the dafsync_test helpers rls_authorization.sql creates.

\set ON_ERROR_STOP on

\set reader '''11111111-1111-4111-8111-111111111111'''
\set author '''22222222-2222-4222-8222-222222222222'''
\set newbie '''33333333-3333-4333-8333-333333333333'''
\set admin  '''44444444-4444-4444-8444-444444444444'''

-- Start from nothing: the play counter's own suite leaves its plays behind.
truncate public.shiur_plays, public.shiur_play_days, public.shiur_viewer_counts, public.shiur_live_totals;
delete from public.partner_members;

-- ---------------------------------------------------------------------------
-- The list of partner addresses: an admin's to keep, nobody else's to see.
-- ---------------------------------------------------------------------------
select dafsync_test.check('a reader cannot add themselves as a partner',
  dafsync_test.attempt('authenticated', :reader, $$insert into public.partner_members (email, partner) values ('reader@example.test', 'mdy')$$),
  '42501');
select dafsync_test.check('anon cannot add a partner',
  dafsync_test.attempt('anon', null, $$insert into public.partner_members (email, partner) values ('reader@example.test', 'mdy')$$),
  '42501');
select dafsync_test.check('an admin adds a partner address',
  dafsync_test.attempt('authenticated', :admin, $$insert into public.partner_members (email, partner) values ('reader@example.test', 'mdy')$$),
  'OK');
select dafsync_test.check('who added it is noted',
  (select added_by::text from public.partner_members where email = 'reader@example.test'), '44444444-4444-4444-8444-444444444444');
select dafsync_test.check('an address can be listed before its account exists',
  dafsync_test.attempt('authenticated', :admin, $$insert into public.partner_members (email, partner) values ('not-yet@mdy.example', 'mdy')$$),
  'OK');
select dafsync_test.check('an address is kept in lower case',
  dafsync_test.attempt('authenticated', :admin, $$insert into public.partner_members (email, partner) values ('Someone@Example.test', 'mdy')$$),
  '23514');
select dafsync_test.check('what is not an address is refused',
  dafsync_test.attempt('authenticated', :admin, $$insert into public.partner_members (email, partner) values ('everyone', 'mdy')$$),
  '23514');
select dafsync_test.check('a partner that does not exist is refused',
  dafsync_test.attempt('authenticated', :admin, $$insert into public.partner_members (email, partner) values ('x@example.test', 'everything')$$),
  '23514');
select dafsync_test.check('a reader does not see the list',
  dafsync_test.read_as('authenticated', :reader, 'select count(*)::text from public.partner_members'), '0');
select dafsync_test.check('a partner does not see the list either',
  dafsync_test.read_as('authenticated', :reader, 'select count(*)::text from public.partner_members'), '0');
select dafsync_test.check('anon cannot read the list',
  dafsync_test.read_as('anon', null, 'select count(*)::text from public.partner_members'), 'ERROR:42501');
select dafsync_test.check('an admin sees the list',
  dafsync_test.read_as('authenticated', :admin, 'select count(*)::text from public.partner_members'), '2');
select dafsync_test.check('a partner cannot remove an address',
  dafsync_test.attempt_rows('authenticated', :reader, $$delete from public.partner_members where email = 'not-yet@mdy.example'$$), '0');
select dafsync_test.check('nobody can change an address into another',
  dafsync_test.attempt('authenticated', :admin, $$update public.partner_members set email = 'other@example.test' where email = 'not-yet@mdy.example'$$), '42501');
select dafsync_test.check('an admin removes an address',
  dafsync_test.attempt_rows('authenticated', :admin, $$delete from public.partner_members where email = 'not-yet@mdy.example'$$), '1');

-- ---------------------------------------------------------------------------
-- Who is a partner.
-- ---------------------------------------------------------------------------
select dafsync_test.check('the listed account is a partner',
  dafsync_test.read_as('authenticated', :reader, 'select public.my_partner()'), 'mdy');
select dafsync_test.check('an account that is not listed is not',
  dafsync_test.read_as('authenticated', :author, $$select coalesce(public.my_partner(), 'none')$$), 'none');
select dafsync_test.check('anon cannot ask',
  dafsync_test.read_as('anon', null, 'select public.my_partner()'), 'ERROR:42501');
select dafsync_test.check('whose shiurim a partner sees is not the API''s to answer',
  dafsync_test.read_as('authenticated', :reader, $$select public.partner_maggidim('mdy')::text$$), 'ERROR:42501');

-- However the account's address is capitalised, it is the listed one.
update auth.users set email = 'Reader@Example.TEST' where id = :reader;
select dafsync_test.check('the address is compared without regard to case',
  dafsync_test.read_as('authenticated', :reader, 'select public.my_partner()'), 'mdy');
update auth.users set email = 'reader@example.test' where id = :reader;

-- A listed address is not enough: the account has to have confirmed it.
insert into public.partner_members (email, partner) values ('newbie@example.test', 'mdy');
update auth.users set email_confirmed_at = null where id = :newbie;
select dafsync_test.check('an account that never confirmed its address is not a partner',
  dafsync_test.read_as('authenticated', :newbie, $$select coalesce(public.my_partner(), 'none')$$), 'none');
select dafsync_test.check('and cannot read the report',
  dafsync_test.read_as('authenticated', :newbie, $$select public.partner_report('mdy', current_date - 6, current_date)::text$$), 'ERROR:42501');
update auth.users set email_confirmed_at = now() where id = :newbie;
select dafsync_test.check('once it is confirmed, it is',
  dafsync_test.read_as('authenticated', :newbie, 'select public.my_partner()'), 'mdy');
delete from public.partner_members where email = 'newbie@example.test';

-- A profile's own email column is not what is read (it could never be changed
-- by its owner anyway: profiles_guard_update).
select dafsync_test.check('an account cannot become a partner through its profile',
  dafsync_test.attempt('authenticated', :author, $$update public.profiles set email = 'reader@example.test' where id = '22222222-2222-4222-8222-222222222222'$$),
  '42501');

-- ---------------------------------------------------------------------------
-- The numbers. T is today in Jerusalem.
-- ---------------------------------------------------------------------------
select (now() at time zone 'Asia/Jerusalem')::date as t \gset

-- Days the roll-up finished with long ago: only their totals are left.
insert into public.shiur_play_days (day, maggid, tractate, daf, language, variant, kind, source, audio, plays, seconds, finished) values
  (:'t'::date - 10, 'stefansky', 'Arakhin', 5, 'en', 'regular', 'recorded', 'mdy',     false, 10, 6000, 4),
  (:'t'::date - 10, 'stefansky', 'Arakhin', 5, 'he', 'regular', 'recorded', 'youtube', false,  2,  600, 0),
  (:'t'::date - 10, 'bornstein', 'Arakhin', 5, 'en', 'regular', 'recorded', 'lakewood', true, 50, 9999, 9),
  (:'t'::date - 20, 'stefansky', 'Arakhin', 2, 'en', 'regular', 'recorded', 'mdy',     false,  7,  700, 1),
  -- A total for yesterday that the roll-up has not caught up with: the plays
  -- themselves are what is read for the last few days.
  (:'t'::date - 1,  'stefansky', 'Arakhin', 9, 'en', 'regular', 'recorded', 'mdy',     false, 999, 999999, 999);
insert into public.shiur_live_totals (video_id, day, maggid, tractate, daf, language, plays, seconds, peak_viewers) values
  ('oldlive0001', :'t'::date - 10, 'stefansky', 'Arakhin', 5, 'en', 30, 9000, 12),
  ('oldlive0002', :'t'::date - 10, 'bornstein', 'Arakhin', 5, 'en', 80, 9000, 40);

-- Yesterday's plays (at noon in Jerusalem, so the day is the same whenever this runs).
select ((:'t'::date - 1)::timestamp + interval '12 hours') at time zone 'Asia/Jerusalem' as noon \gset
insert into public.shiur_plays (id, started_at, updated_at, day, maggid, tractate, daf, language, variant, video_id, kind, source, audio, page, seconds, furthest_seconds, duration_seconds, viewer) values
  (gen_random_uuid(), :'noon', :'noon'::timestamptz + interval '100 seconds', :'t'::date - 1, 'stefansky', 'Arakhin', 9, 'en', 'regular',  'recvideo001', 'recorded', 'mdy', false, 'player', 100, 950, 1000, 'aaaaaaaaaaaaaaaa'),
  (gen_random_uuid(), :'noon', :'noon'::timestamptz + interval '50 seconds',  :'t'::date - 1, 'stefansky', 'Arakhin', 9, 'en', 'regular',  'recvideo001', 'recorded', 'mdy', false, 'browse', 50,   50, 1000, 'bbbbbbbbbbbbbbbb'),
  (gen_random_uuid(), :'noon', :'noon'::timestamptz + interval '40 seconds',  :'t'::date - 1, 'stefansky', 'Arakhin', 9, 'en', 'chazarah', 'recvideo002', 'recorded', 'mdy', true,  'player', 40,   40,  900, 'aaaaaaaaaaaaaaaa'),
  (gen_random_uuid(), :'noon', :'noon'::timestamptz + interval '70 seconds',  :'t'::date - 1, 'bornstein', 'Arakhin', 9, 'en', 'regular',  'lkwdvideo01', 'recorded', 'lakewood', true, 'player', 70, 70, 900, 'eeeeeeeeeeeeeeee'),
  -- A livestream two devices watched at the same time.
  (gen_random_uuid(), :'noon', :'noon'::timestamptz + interval '600 seconds', :'t'::date - 1, 'stefansky', 'Arakhin', 10, 'en', 'regular', 'livevid0001', 'live', 'youtube', false, 'player', 600, null, null, 'aaaaaaaaaaaaaaaa'),
  (gen_random_uuid(), :'noon'::timestamptz + interval '60 seconds', :'noon'::timestamptz + interval '660 seconds', :'t'::date - 1, 'stefansky', 'Arakhin', 10, 'en', 'regular', 'livevid0001', 'live', 'youtube', false, 'player', 600, null, null, 'cccccccccccccccc'),
  -- A livestream on the air this minute, and another maggid's.
  (gen_random_uuid(), now() - interval '5 minutes', now(), :'t'::date, 'stefansky', 'Arakhin', 11, 'en', 'regular', 'livenow0001', 'live', 'youtube', false, 'player', 300, null, null, 'dddddddddddddddd'),
  (gen_random_uuid(), now() - interval '5 minutes', now(), :'t'::date, 'bornstein', 'Arakhin', 11, 'en', 'regular', 'livenow0002', 'live', 'youtube', false, 'player', 300, null, null, 'ffffffffffffffff');

-- Who may read it.
select dafsync_test.check('anon cannot read a report',
  dafsync_test.read_as('anon', null, $$select public.partner_report('mdy', current_date - 6, current_date)::text$$), 'ERROR:42501');
select dafsync_test.check('a signed-in reader who is no partner cannot',
  dafsync_test.read_as('authenticated', :author, $$select public.partner_report('mdy', current_date - 6, current_date)::text$$), 'ERROR:42501');
select dafsync_test.check('a partner cannot read a report that is not theirs',
  dafsync_test.read_as('authenticated', :reader, $$select public.partner_report('lakewood', current_date - 6, current_date)::text$$), 'ERROR:42501');
select dafsync_test.check('a partner still reads no play rows',
  dafsync_test.read_as('authenticated', :reader, 'select count(*)::text from public.shiur_plays'), '0');
select dafsync_test.check('nor the daily totals directly',
  dafsync_test.read_as('authenticated', :reader, 'select count(*)::text from public.shiur_play_days'), '0');
select dafsync_test.check('an admin is told a partner does not exist',
  dafsync_test.read_as('authenticated', :admin, $$select public.partner_report('lakewood', current_date - 6, current_date)::text$$), 'ERROR:22023');
select dafsync_test.check('a stretch that ends before it begins is refused',
  dafsync_test.read_as('authenticated', :reader, $$select public.partner_report('mdy', current_date, current_date - 1)::text$$), 'ERROR:22023');
select dafsync_test.check('a stretch of more than three years is refused',
  dafsync_test.read_as('authenticated', :reader, $$select public.partner_report('mdy', current_date - 1101, current_date)::text$$), 'ERROR:22023');
select dafsync_test.check('a stretch with no dates is refused',
  dafsync_test.read_as('authenticated', :reader, $$select public.partner_report('mdy', null, null)::text$$), 'ERROR:22023');

-- The last 14 days, as the partner reads them.
select dafsync_test.read_as('authenticated', :reader,
  format($$select public.partner_report('mdy', %L::date - 13, %L::date)::text$$, :'t', :'t')) as report \gset

select dafsync_test.check('the report is the partner''s', (:'report'::jsonb)->>'partner', 'mdy');
select dafsync_test.check('it says which days it covers',
  concat_ws(' ', (:'report'::jsonb)->>'from', (:'report'::jsonb)->>'to', (:'report'::jsonb)->>'today'),
  concat_ws(' ', :'t'::date - 13, :'t'::date, :'t'::date));
select dafsync_test.check('plays: the old days'' totals, yesterday''s plays and today''s',
  (:'report'::jsonb)->'totals'->>'plays', '18');
select dafsync_test.check('seconds listened', (:'report'::jsonb)->'totals'->>'seconds', '8290');
select dafsync_test.check('plays that reached the end', (:'report'::jsonb)->'totals'->>'finished', '5');
select dafsync_test.check('plays of recordings, which is what finishing is out of', (:'report'::jsonb)->'totals'->>'recorded_plays', '15');
select dafsync_test.check('distinct devices', (:'report'::jsonb)->'totals'->>'devices', '4');
select dafsync_test.check('the stretch before it',
  concat_ws(' ', (:'report'::jsonb)->'previous'->>'from', (:'report'::jsonb)->'previous'->>'to',
            (:'report'::jsonb)->'previous'->>'plays', (:'report'::jsonb)->'previous'->>'seconds', (:'report'::jsonb)->'previous'->>'devices'),
  concat_ws(' ', :'t'::date - 27, :'t'::date - 14, 7, 700, 0));
select dafsync_test.check('the first day there are numbers for', (:'report'::jsonb)->>'first_day', (:'t'::date - 20)::text);
select dafsync_test.check('one entry per day that had plays, in order',
  (select string_agg(concat((d->>'day')::date - :'t'::date, ':', d->>'plays', ':', d->>'seconds'), ' ' order by ordinality)
     from jsonb_array_elements((:'report'::jsonb)->'days') with ordinality as x(d, ordinality)),
  '-10:12:6600 -1:5:1390 0:1:300');
select dafsync_test.check('yesterday is read from its plays, not from a total the roll-up has yet to redo',
  (select d->>'plays' from jsonb_array_elements((:'report'::jsonb)->'days') d where (d->>'day')::date = :'t'::date - 1), '5');
select dafsync_test.check('live and recorded',
  concat_ws(' ', (:'report'::jsonb)#>>'{splits,kind,recorded,plays}', (:'report'::jsonb)#>>'{splits,kind,live,plays}'), '15 3');
select dafsync_test.check('English and Hebrew',
  concat_ws(' ', (:'report'::jsonb)#>>'{splits,language,en,plays}', (:'report'::jsonb)#>>'{splits,language,he,plays}'), '16 2');
select dafsync_test.check('the full shiur and the chazarah',
  concat_ws(' ', (:'report'::jsonb)#>>'{splits,variant,regular,plays}', (:'report'::jsonb)#>>'{splits,variant,chazarah,plays}'), '17 1');
select dafsync_test.check('the maggid''s own server and YouTube',
  concat_ws(' ', (:'report'::jsonb)#>>'{splits,source,mdy,plays}', (:'report'::jsonb)#>>'{splits,source,youtube,plays}'), '13 5');
select dafsync_test.check('watching and listening',
  concat_ws(' ', (:'report'::jsonb)#>>'{splits,audio,video,plays}', (:'report'::jsonb)#>>'{splits,audio,audio,plays}',
            (:'report'::jsonb)#>>'{splits,audio,audio,seconds}'), '17 1 40');
select dafsync_test.check('one row per shiur', jsonb_array_length((:'report'::jsonb)->'shiurim')::text, '6');
select dafsync_test.check('the most played shiur comes first, with its numbers',
  (select concat_ws('|', s->>'maggid', s->>'tractate', s->>'daf', s->>'language', s->>'variant', s->>'plays', s->>'seconds', s->>'finished', s->>'recorded_plays')
     from (select (:'report'::jsonb)->'shiurim'->0 as s) first),
  'stefansky|Arakhin|5|en|regular|10|6000|4|10');
select dafsync_test.check('a shiur played yesterday',
  (select concat_ws('|', s->>'plays', s->>'seconds', s->>'finished', s->>'recorded_plays')
     from jsonb_array_elements((:'report'::jsonb)->'shiurim') s
    where s->>'daf' = '9' and s->>'variant' = 'regular'),
  '2|150|1|2');
select dafsync_test.check('a livestream has plays but nothing to finish',
  (select concat_ws('|', s->>'plays', s->>'finished', s->>'recorded_plays')
     from jsonb_array_elements((:'report'::jsonb)->'shiurim') s where s->>'daf' = '10'),
  '2|0|0');
select dafsync_test.check('the livestreams, the newest first: one on the air, yesterday''s, and an old one from its totals',
  (select string_agg(concat_ws(':', l->>'video_id', (l->>'day')::date - :'t'::date, l->>'plays', l->>'seconds', l->>'peak_viewers'), ' ' order by ordinality)
     from jsonb_array_elements((:'report'::jsonb)->'live') with ordinality as x(l, ordinality)),
  'livenow0001:0:1:300:1 livevid0001:-1:2:1200:2 oldlive0001:-10:30:9000:12');
select dafsync_test.check('devices listening this minute', (:'report'::jsonb)#>>'{now,listening}', '1');
select dafsync_test.check('the stream on the air and how many are watching it',
  concat_ws(':', (:'report'::jsonb)#>>'{now,live,0,video_id}', (:'report'::jsonb)#>>'{now,live,0,daf}', (:'report'::jsonb)#>>'{now,live,0,watching}'),
  'livenow0001:11:1');
select dafsync_test.check('only one stream is the partner''s', jsonb_array_length((:'report'::jsonb)#>'{now,live}')::text, '1');
select dafsync_test.check('nothing of another maggid''s is anywhere in it',
  (:'report' ~ 'bornstein|lakewood|oldlive0002|livenow0002|lkwdvideo01')::text, 'false');
select dafsync_test.check('nothing in it names a device',
  (:'report' ~ 'aaaaaaaaaaaaaaaa|bbbbbbbbbbbbbbbb|cccccccccccccccc|dddddddddddddddd')::text, 'false');

-- An admin reads the same report.
select dafsync_test.check('an admin reads a partner''s report',
  dafsync_test.read_as('authenticated', :admin,
    format($$select public.partner_report('mdy', %L::date - 13, %L::date)->'totals'->>'plays'$$, :'t', :'t')), '18');

-- One day, and a day with nothing.
select dafsync_test.check('a single day',
  dafsync_test.read_as('authenticated', :reader,
    format($$select concat_ws(' ', r->'totals'->>'plays', r->'totals'->>'devices', r->'previous'->>'plays', jsonb_array_length(r->'live'))
               from (select public.partner_report('mdy', %L::date - 1, %L::date - 1) as r) x$$, :'t', :'t')), '5 3 0 1');
select dafsync_test.check('a day with nothing is zeros, not nulls',
  dafsync_test.read_as('authenticated', :reader,
    format($$select concat_ws(' ', r->'totals'->>'plays', r->'totals'->>'seconds', r->'totals'->>'devices', r->>'days', r->>'shiurim', r->>'live', r->'splits'->>'kind')
               from (select public.partner_report('mdy', %L::date - 5, %L::date - 5) as r) x$$, :'t', :'t')), '0 0 0 [] [] [] {}');

-- Distinct devices come from the plays, which are kept 90 days: a stretch that
-- begins before that has none to give.
select dafsync_test.check('devices are not given for a stretch that begins more than 90 days back',
  dafsync_test.read_as('authenticated', :reader,
    format($$select coalesce(public.partner_report('mdy', %L::date - 120, %L::date)->'totals'->>'devices', 'none')$$, :'t', :'t')), 'none');
select dafsync_test.check('but its plays are all there',
  dafsync_test.read_as('authenticated', :reader,
    format($$select public.partner_report('mdy', %L::date - 120, %L::date)->'totals'->>'plays'$$, :'t', :'t')), '25');

-- After the roll-up has run, the report says the same.
select public.roll_up_shiur_plays();
select dafsync_test.check('the same total once the roll-up has redone yesterday',
  dafsync_test.read_as('authenticated', :reader,
    format($$select public.partner_report('mdy', %L::date - 13, %L::date)->'totals'->>'plays'$$, :'t', :'t')), '18');

-- Removed from the list, a partner reads nothing more.
delete from public.partner_members where email = 'reader@example.test';
select dafsync_test.check('an address taken off the list loses the report',
  dafsync_test.read_as('authenticated', :reader, $$select public.partner_report('mdy', current_date - 6, current_date)::text$$), 'ERROR:42501');

do $$ begin raise notice 'ALL PARTNER DASHBOARD TESTS PASSED'; end $$;
