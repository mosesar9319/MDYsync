-- Tests for the hours, devices and countries of a partner's plays (migration
-- 20261224150000_play_audience).
--
-- That a play is written with the kind of device and the country and nothing
-- finer, who may read the totals, that the numbers are right, and that a
-- country too small to hide one listener is never named. Runs after
-- partner_dashboard.sql in run-tests.sh and uses the dafsync_test helpers
-- rls_authorization.sql creates.

\set ON_ERROR_STOP on

\set reader '''11111111-1111-4111-8111-111111111111'''
\set author '''22222222-2222-4222-8222-222222222222'''
\set admin  '''44444444-4444-4444-8444-444444444444'''

truncate public.shiur_plays, public.shiur_play_days, public.shiur_viewer_counts, public.shiur_live_totals,
         public.shiur_play_hours, public.shiur_play_facets;
delete from public.partner_members;
insert into public.partner_members (email, partner) values ('reader@example.test', 'mdy');

-- The network writes the country on the request; here the test does.
create or replace function dafsync_test.from_country(p_country text)
returns void language sql as $$
  select set_config('request.headers',
    case when p_country is null then '' else json_build_object('cf-ipcountry', p_country, 'user-agent', 'a browser')::text end, false);
$$;
create or replace function dafsync_test.play(p_id text, p_viewer text, p_device text default null, p_maggid text default 'stefansky')
returns text language sql as $$
  select dafsync_test.attempt('anon', null, format(
    $f$select public.record_play(%L, %L, 'Menachot', 25, 'en', 'regular', 'abcdefghijk', 'recorded', 'mdy', false, 'player', 30, 31, 3600, %L, %L)$f$,
    p_id, p_maggid, p_viewer, p_device));
$$;
create or replace function dafsync_test.kept(p_id text)
returns text language sql as $$
  select concat_ws('|', coalesce(device, 'none'), coalesce(country, 'none')) from public.shiur_plays where id = p_id::uuid;
$$;

-- ---------------------------------------------------------------------------
-- What a play is written with.
-- ---------------------------------------------------------------------------
select dafsync_test.from_country('US');
select dafsync_test.check('a play is recorded with its kind of device',
  dafsync_test.play('bbbbbbbb-0000-4000-8000-000000000001', 'aaaaaaaaaaaaaaa1', 'iphone'), 'OK');
select dafsync_test.check('the device and the country are kept',
  dafsync_test.kept('bbbbbbbb-0000-4000-8000-000000000001'), 'iphone|US');

select dafsync_test.from_country('il');
select dafsync_test.play('bbbbbbbb-0000-4000-8000-000000000002', 'aaaaaaaaaaaaaaa2', 'windows');
select dafsync_test.check('a country in small letters is the same country',
  dafsync_test.kept('bbbbbbbb-0000-4000-8000-000000000002'), 'windows|IL');

select dafsync_test.from_country('XX');
select dafsync_test.play('bbbbbbbb-0000-4000-8000-000000000003', 'aaaaaaaaaaaaaaa3', 'mac');
select dafsync_test.check('a country the network does not know is no country',
  dafsync_test.kept('bbbbbbbb-0000-4000-8000-000000000003'), 'mac|none');
select dafsync_test.from_country('T1');
select dafsync_test.play('bbbbbbbb-0000-4000-8000-000000000004', 'aaaaaaaaaaaaaaa4', 'ipad');
select dafsync_test.check('nor is Tor',
  dafsync_test.kept('bbbbbbbb-0000-4000-8000-000000000004'), 'ipad|none');
select dafsync_test.from_country('United States; drop table shiur_plays');
select dafsync_test.check('a header that is not two letters does not stop the play',
  dafsync_test.play('bbbbbbbb-0000-4000-8000-000000000005', 'aaaaaaaaaaaaaaa5', 'android_phone'), 'OK');
select dafsync_test.check('and is not kept',
  dafsync_test.kept('bbbbbbbb-0000-4000-8000-000000000005'), 'android_phone|none');
select dafsync_test.from_country(null);
select dafsync_test.check('a request with no headers at all is still a play',
  dafsync_test.play('bbbbbbbb-0000-4000-8000-000000000006', 'aaaaaaaaaaaaaaa6', 'android_tablet'), 'OK');
select dafsync_test.check('with no country',
  dafsync_test.kept('bbbbbbbb-0000-4000-8000-000000000006'), 'android_tablet|none');

select dafsync_test.from_country('GB');
select dafsync_test.check('a device the counter has no word for does not stop the play',
  dafsync_test.play('bbbbbbbb-0000-4000-8000-000000000007', 'aaaaaaaaaaaaaaa7', 'Mozilla/5.0 (Windows NT 10.0)'), 'OK');
select dafsync_test.check('and is not kept: only the seven kinds are',
  dafsync_test.kept('bbbbbbbb-0000-4000-8000-000000000007'), 'none|GB');
select dafsync_test.check('a page that still sends fifteen things is answered',
  dafsync_test.attempt('anon', null, $$select public.record_play('bbbbbbbb-0000-4000-8000-000000000008',
    'stefansky', 'Menachot', 25, 'en', 'regular', 'abcdefghijk', 'recorded', 'mdy', false, 'player', 30, 31, 3600, 'aaaaaaaaaaaaaaa8')$$), 'OK');
select dafsync_test.check('its play has a country and no device',
  dafsync_test.kept('bbbbbbbb-0000-4000-8000-000000000008'), 'none|GB');
select dafsync_test.check('there is one record_play, not two',
  (select count(*)::text from pg_proc where pronamespace = 'public'::regnamespace and proname = 'record_play'), '1');

-- What the play is on and from is fixed by its first report.
select dafsync_test.from_country('FR');
select dafsync_test.check('a later report of the same play is taken',
  dafsync_test.play('bbbbbbbb-0000-4000-8000-000000000001', 'aaaaaaaaaaaaaaa1', 'windows'), 'OK');
select dafsync_test.check('and changes neither the device nor the country',
  dafsync_test.kept('bbbbbbbb-0000-4000-8000-000000000001'), 'iphone|US');

select dafsync_test.check('no column of a play could hold an address or an account',
  (select count(*)::text from information_schema.columns
    where table_schema = 'public' and table_name in ('shiur_plays', 'shiur_play_hours', 'shiur_play_facets')
      and (data_type in ('uuid', 'inet', 'cidr') and column_name <> 'id' or column_name ~ 'user|email|ip|address|agent|city|region')),
  '0');
select dafsync_test.check('a play''s country can only be two letters',
  (select count(*)::text from pg_constraint where conrelid = 'public.shiur_plays'::regclass and pg_get_constraintdef(oid) like '%country%[A-Z]{2}%'), '1');

-- ---------------------------------------------------------------------------
-- Who may read what.
-- ---------------------------------------------------------------------------
select dafsync_test.check('anon cannot read the audience',
  dafsync_test.read_as('anon', null, $$select public.partner_audience('mdy', current_date - 6, current_date)::text$$), 'ERROR:42501');
select dafsync_test.check('a signed-in reader who is no partner cannot',
  dafsync_test.read_as('authenticated', :author, $$select public.partner_audience('mdy', current_date - 6, current_date)::text$$), 'ERROR:42501');
select dafsync_test.check('a partner can',
  dafsync_test.read_as('authenticated', :reader, $$select public.partner_audience('mdy', current_date - 6, current_date)->>'partner'$$), 'mdy');
select dafsync_test.check('an admin can',
  dafsync_test.read_as('authenticated', :admin, $$select public.partner_audience('mdy', current_date - 6, current_date)->>'partner'$$), 'mdy');
select dafsync_test.check('a partner that does not exist has no audience',
  dafsync_test.read_as('authenticated', :admin, $$select public.partner_audience('everything', current_date - 6, current_date)::text$$), 'ERROR:22023');
select dafsync_test.check('days the wrong way round are refused',
  dafsync_test.read_as('authenticated', :reader, $$select public.partner_audience('mdy', current_date, current_date - 6)::text$$), 'ERROR:22023');
select dafsync_test.check('so is a stretch of more than 1100 days',
  dafsync_test.read_as('authenticated', :reader, $$select public.partner_audience('mdy', current_date - 1101, current_date)::text$$), 'ERROR:22023');
select dafsync_test.check('a partner does not see the hours table',
  dafsync_test.read_as('authenticated', :reader, 'select count(*)::text from public.shiur_play_hours'), '0');
select dafsync_test.check('nor the devices and countries table',
  dafsync_test.read_as('authenticated', :reader, 'select count(*)::text from public.shiur_play_facets'), '0');
select dafsync_test.check('anon cannot read either',
  dafsync_test.read_as('anon', null, 'select count(*)::text from public.shiur_play_facets'), 'ERROR:42501');
select dafsync_test.check('nobody writes the totals directly',
  dafsync_test.attempt('authenticated', :admin, $$insert into public.shiur_play_facets values (current_date, 'stefansky', 'country', 'US', 1000000, 1)$$), '42501');
select dafsync_test.check('the audience roll-up cannot be run through the API',
  dafsync_test.attempt('authenticated', :admin, 'select public.roll_up_shiur_audience(current_date)'), '42501');
select dafsync_test.check('which countries are named is not the API''s to answer',
  dafsync_test.read_as('authenticated', :admin, 'select count(*)::text from public.shiur_named_countries(current_date)'), 'ERROR:42501');

-- ---------------------------------------------------------------------------
-- The numbers. T is today in Jerusalem.
-- ---------------------------------------------------------------------------
truncate public.shiur_plays;
select (now() at time zone 'Asia/Jerusalem')::date as t \gset
-- Yesterday at noon and at 9 in the evening, in Jerusalem.
select ((:'t'::date - 1)::timestamp + interval '12 hours') at time zone 'Asia/Jerusalem' as noon \gset
select ((:'t'::date - 1)::timestamp + interval '21 hours') at time zone 'Asia/Jerusalem' as evening \gset

-- A day the roll-up finished with long ago (in an earlier month, whenever this
-- runs): only its totals are left.
insert into public.shiur_play_days (day, maggid, tractate, daf, language, variant, kind, source, audio, plays, seconds, finished) values
  (:'t'::date - 40, 'stefansky', 'Arakhin', 5, 'en', 'regular', 'recorded', 'mdy', false, 4, 4000, 1);
insert into public.shiur_play_hours (hour, maggid, plays, seconds) values
  (((:'t'::date - 40)::timestamp + interval '21 hours') at time zone 'Asia/Jerusalem', 'stefansky', 4, 4000),
  (((:'t'::date - 40)::timestamp + interval '21 hours') at time zone 'Asia/Jerusalem', 'bornstein', 50, 9999),
  -- An hour of yesterday the roll-up has not caught up with: the plays are what is read.
  (:'noon', 'stefansky', 999, 999999);
insert into public.shiur_play_facets (day, maggid, facet, value, plays, seconds) values
  (:'t'::date - 40, 'stefansky', 'device',  'iphone',  3, 3000),
  (:'t'::date - 40, 'stefansky', 'device',  'unknown', 1, 1000),
  (:'t'::date - 40, 'stefansky', 'country', 'US',      3, 3000),
  (:'t'::date - 40, 'stefansky', 'country', 'other',   1, 1000),
  (:'t'::date - 40, 'bornstein', 'country', 'CA',     50, 9999),
  (:'t'::date - 1,  'stefansky', 'device',  'windows', 999, 999999),
  (:'t'::date - 1,  'stefansky', 'country', 'IL',      999, 999999);

insert into public.shiur_plays (id, started_at, updated_at, day, maggid, tractate, daf, language, variant, video_id, kind, source, audio, page, seconds, viewer, device, country) values
  -- Three devices in the United States: enough to name it.
  (gen_random_uuid(), :'noon',    :'noon',    :'t'::date - 1, 'stefansky', 'Arakhin', 9, 'en', 'regular', 'recvideo001', 'recorded', 'mdy', false, 'player', 100, 'aaaaaaaaaaaaaaaa', 'iphone',  'US'),
  (gen_random_uuid(), :'noon',    :'noon',    :'t'::date - 1, 'stefansky', 'Arakhin', 9, 'en', 'regular', 'recvideo001', 'recorded', 'mdy', false, 'player', 200, 'bbbbbbbbbbbbbbbb', 'iphone',  'US'),
  (gen_random_uuid(), :'evening', :'evening', :'t'::date - 1, 'stefansky', 'Arakhin', 9, 'en', 'regular', 'recvideo001', 'recorded', 'mdy', false, 'player', 300, 'cccccccccccccccc', 'windows', 'US'),
  -- Two devices in France, however often they play: not enough.
  (gen_random_uuid(), :'evening', :'evening', :'t'::date - 1, 'stefansky', 'Arakhin', 9, 'en', 'regular', 'recvideo001', 'recorded', 'mdy', false, 'player', 40, 'dddddddddddddddd', 'mac', 'FR'),
  (gen_random_uuid(), :'evening', :'evening', :'t'::date - 1, 'stefansky', 'Arakhin', 9, 'en', 'regular', 'recvideo001', 'recorded', 'mdy', false, 'player', 40, 'dddddddddddddddd', 'mac', 'FR'),
  (gen_random_uuid(), :'evening', :'evening', :'t'::date - 1, 'stefansky', 'Arakhin', 9, 'en', 'regular', 'recvideo001', 'recorded', 'mdy', false, 'player', 40, 'dddddddddddddddd', 'mac', 'FR'),
  (gen_random_uuid(), :'evening', :'evening', :'t'::date - 1, 'stefansky', 'Arakhin', 9, 'en', 'regular', 'recvideo001', 'recorded', 'mdy', false, 'player', 40, 'eeeeeeeeeeeeeeee', 'ipad', 'FR'),
  -- Three plays in Belgium from devices that keep no number: nobody can say they are three.
  (gen_random_uuid(), :'evening', :'evening', :'t'::date - 1, 'stefansky', 'Arakhin', 9, 'en', 'regular', 'recvideo001', 'recorded', 'mdy', false, 'player', 30, null, 'other', 'BE'),
  (gen_random_uuid(), :'evening', :'evening', :'t'::date - 1, 'stefansky', 'Arakhin', 9, 'en', 'regular', 'recvideo001', 'recorded', 'mdy', false, 'player', 30, null, 'other', 'BE'),
  (gen_random_uuid(), :'evening', :'evening', :'t'::date - 1, 'stefansky', 'Arakhin', 9, 'en', 'regular', 'recvideo001', 'recorded', 'mdy', false, 'player', 30, null, 'other', 'BE'),
  -- A play from before the device and the country were written.
  (gen_random_uuid(), :'noon',    :'noon',    :'t'::date - 1, 'stefansky', 'Arakhin', 9, 'en', 'regular', 'recvideo001', 'recorded', 'mdy', false, 'player', 50, 'ffffffffffffffff', null, null),
  -- Another maggid's, in a country of its own.
  (gen_random_uuid(), :'noon', :'noon', :'t'::date - 1, 'bornstein', 'Arakhin', 9, 'en', 'regular', 'lkwdvideo01', 'recorded', 'lakewood', true, 'player', 70, '1111111111111111', 'windows', 'CA'),
  (gen_random_uuid(), :'noon', :'noon', :'t'::date - 1, 'bornstein', 'Arakhin', 9, 'en', 'regular', 'lkwdvideo01', 'recorded', 'lakewood', true, 'player', 70, '2222222222222222', 'windows', 'CA'),
  (gen_random_uuid(), :'noon', :'noon', :'t'::date - 1, 'bornstein', 'Arakhin', 9, 'en', 'regular', 'lkwdvideo01', 'recorded', 'lakewood', true, 'player', 70, '3333333333333333', 'windows', 'CA'),
  -- France again, from another maggid's listeners: they do not make it three for this one.
  (gen_random_uuid(), :'noon', :'noon', :'t'::date - 1, 'bornstein', 'Arakhin', 9, 'en', 'regular', 'lkwdvideo01', 'recorded', 'lakewood', true, 'player', 70, '4444444444444444', 'windows', 'FR');

create or replace function dafsync_test.audience(p_from date, p_to date, p_path text, p_tz text default null)
returns text language sql as $$
  select dafsync_test.read_as('authenticated', '11111111-1111-4111-8111-111111111111',
    format($f$select public.partner_audience('mdy', %L, %L%s) #>> %L$f$,
      p_from, p_to, case when p_tz is null then '' else format(', %L', p_tz) end, p_path));
$$;

-- Yesterday alone: read from the plays.
select dafsync_test.check('a country with three devices is named',
  dafsync_test.audience(:'t'::date - 1, :'t'::date, '{countries,0}'), '{"plays": 3, "country": "US", "seconds": 600}');
select dafsync_test.check('countries with fewer are counted together',
  dafsync_test.read_as('authenticated', :reader, format(
    $$select string_agg(c->>'country' || ':' || (c->>'plays'), ',' order by c->>'country')
        from jsonb_array_elements(public.partner_audience('mdy', %L::date - 1, %L::date)->'countries') c$$, :'t', :'t')),
  'US:3,other:7,unknown:1');
select dafsync_test.check('a small country''s name is nowhere in the answer',
  dafsync_test.read_as('authenticated', :reader, format(
    $$select (public.partner_audience('mdy', %L::date - 1, %L::date)::text ~ 'FR|BE|CA')::text$$, :'t', :'t')), 'false');
select dafsync_test.check('the stale total for yesterday is not what is read',
  dafsync_test.read_as('authenticated', :reader, format(
    $$select (public.partner_audience('mdy', %L::date - 1, %L::date)::text ~ 'IL|999')::text$$, :'t', :'t')), 'false');
select dafsync_test.check('plays by kind of device',
  dafsync_test.read_as('authenticated', :reader, format(
    $$select string_agg(key || ':' || (value->>'plays'), ',' order by key)
        from jsonb_each(public.partner_audience('mdy', %L::date - 1, %L::date)->'devices')$$, :'t', :'t')),
  'ipad:1,iphone:2,mac:3,other:3,unknown:1,windows:1');
select dafsync_test.check('seconds by kind of device',
  dafsync_test.audience(:'t'::date - 1, :'t'::date, '{devices,iphone,seconds}'), '300');
select dafsync_test.check('plays by hour of the day, in Jerusalem unless asked otherwise',
  dafsync_test.read_as('authenticated', :reader, format(
    $$select string_agg((h->>'hour') || ':' || (h->>'plays'), ',' order by (h->>'hour')::integer)
        from jsonb_array_elements(public.partner_audience('mdy', %L::date - 1, %L::date)->'hours') h$$, :'t', :'t')),
  '12:3,21:8');
select dafsync_test.check('the hours in the time zone of whoever is looking',
  dafsync_test.read_as('authenticated', :reader, format(
    $$select string_agg((h->>'hour') || ':' || (h->>'plays'), ',' order by (h->>'plays')::integer)
        from jsonb_array_elements(public.partner_audience('mdy', %L::date - 1, %L::date, 'America/New_York')->'hours') h$$, :'t', :'t')),
  format('%s:3,%s:8', extract(hour from :'noon'::timestamptz at time zone 'America/New_York'),
                      extract(hour from :'evening'::timestamptz at time zone 'America/New_York')));
select dafsync_test.check('and it says which zone it answered in',
  dafsync_test.audience(:'t'::date - 1, :'t'::date, '{tz}', 'America/New_York'), 'America/New_York');
select dafsync_test.check('a zone the database does not know is answered in Jerusalem''s',
  dafsync_test.audience(:'t'::date - 1, :'t'::date, '{tz}', 'Mars/Olympus_Mons'), 'Asia/Jerusalem');
select dafsync_test.check('so is something that is not a zone at all',
  dafsync_test.audience(:'t'::date - 1, :'t'::date, '{tz}', $$UTC'; drop table shiur_plays; --$$), 'Asia/Jerusalem');
select dafsync_test.check('the first day a device or a country was written',
  dafsync_test.audience(:'t'::date - 1, :'t'::date, '{since}'), (:'t'::date - 40)::text);

-- The day long ago alone: read from the totals.
select dafsync_test.check('an old day''s hours come from the totals',
  dafsync_test.audience(:'t'::date - 40, :'t'::date - 40, '{hours}'), '[{"hour": 21, "plays": 4, "seconds": 4000}]');
select dafsync_test.check('an old day''s devices come from the totals',
  dafsync_test.audience(:'t'::date - 40, :'t'::date - 40, '{devices}'),
  '{"iphone": {"plays": 3, "seconds": 3000}, "unknown": {"plays": 1, "seconds": 1000}}');
select dafsync_test.check('and its countries, with no other maggid''s among them',
  dafsync_test.audience(:'t'::date - 40, :'t'::date - 40, '{countries}'),
  '[{"plays": 3, "country": "US", "seconds": 3000}, {"plays": 1, "country": "other", "seconds": 1000}]');
select dafsync_test.check('a day with no plays has none',
  dafsync_test.audience(:'t'::date - 5, :'t'::date - 5, '{countries}'), '[]');

-- Both together.
select dafsync_test.check('the totals and the plays add up',
  dafsync_test.read_as('authenticated', :reader, format(
    $$select string_agg(c->>'country' || ':' || (c->>'plays'), ',' order by c->>'country')
        from jsonb_array_elements(public.partner_audience('mdy', %L::date - 45, %L::date)->'countries') c$$, :'t', :'t')),
  'US:6,other:8,unknown:1');
select dafsync_test.check('every play is in some hour',
  dafsync_test.read_as('authenticated', :reader, format(
    $$select sum((h->>'plays')::integer)::text
        from jsonb_array_elements(public.partner_audience('mdy', %L::date - 45, %L::date)->'hours') h$$, :'t', :'t')), '15');
select dafsync_test.check('and on some kind of device',
  dafsync_test.read_as('authenticated', :reader, format(
    $$select sum((value->>'plays')::integer)::text
        from jsonb_each(public.partner_audience('mdy', %L::date - 45, %L::date)->'devices')$$, :'t', :'t')), '15');

-- ---------------------------------------------------------------------------
-- The roll-up.
-- ---------------------------------------------------------------------------
select public.roll_up_shiur_plays();
select dafsync_test.check('the roll-up redid yesterday''s hours',
  (select string_agg(plays::text, ',' order by hour) from public.shiur_play_hours
    where maggid = 'stefansky' and hour >= ((:'t'::date - 1)::timestamp at time zone 'Asia/Jerusalem')), '3,8');
select dafsync_test.check('and yesterday''s devices',
  (select string_agg(value || ':' || plays, ',' order by value) from public.shiur_play_facets
    where maggid = 'stefansky' and facet = 'device' and day = :'t'::date - 1), 'ipad:1,iphone:2,mac:3,other:3,unknown:1,windows:1');
select dafsync_test.check('a small country is not kept by name even in the totals',
  (select string_agg(value || ':' || plays, ',' order by value) from public.shiur_play_facets
    where maggid = 'stefansky' and facet = 'country' and day = :'t'::date - 1), 'US:3,other:7,unknown:1');
select dafsync_test.check('each maggid''s countries are judged by its own listeners',
  (select string_agg(value || ':' || plays, ',' order by value) from public.shiur_play_facets
    where maggid = 'bornstein' and facet = 'country' and day = :'t'::date - 1), 'CA:3,other:1');
select dafsync_test.check('the answer is the same once the roll-up has run',
  dafsync_test.read_as('authenticated', :reader, format(
    $$select string_agg(c->>'country' || ':' || (c->>'plays'), ',' order by c->>'country')
        from jsonb_array_elements(public.partner_audience('mdy', %L::date - 45, %L::date)->'countries') c$$, :'t', :'t')),
  'US:6,other:8,unknown:1');
select dafsync_test.check('the audience adds up to the report''s plays',
  dafsync_test.read_as('authenticated', :reader, format(
    $$select (public.partner_report('mdy', %L::date - 45, %L::date)->'totals'->>'plays')$$, :'t', :'t')), '15');

-- A third device in France later in the month names it, for the whole month.
insert into public.shiur_plays (id, started_at, updated_at, day, maggid, tractate, daf, language, variant, video_id, kind, source, audio, page, seconds, viewer, device, country) values
  (gen_random_uuid(), :'evening', :'evening', :'t'::date - 1, 'stefansky', 'Arakhin', 9, 'en', 'regular', 'recvideo001', 'recorded', 'mdy', false, 'player', 40, 'abababababababab', 'mac', 'FR');
select public.roll_up_shiur_plays();
select dafsync_test.check('with a third device the country is named',
  (select string_agg(value || ':' || plays, ',' order by value) from public.shiur_play_facets
    where maggid = 'stefansky' and facet = 'country' and day = :'t'::date - 1), 'FR:5,US:3,other:3,unknown:1');

-- Run by hand from long ago, it reaches back 45 days and no further: behind
-- that the plays themselves may be gone, and their totals are all there is.
insert into public.shiur_play_facets (day, maggid, facet, value, plays, seconds) values (:'t'::date - 100, 'stefansky', 'country', 'US', 5, 500);
insert into public.shiur_play_hours (hour, maggid, plays, seconds) values (now() - interval '100 days', 'stefansky', 5, 500);
select public.roll_up_shiur_audience(date '2000-01-01');
select dafsync_test.check('totals older than the plays that are kept are left alone',
  (select plays::text from public.shiur_play_facets where day = :'t'::date - 100), '5');
select dafsync_test.check('their hours too',
  (select count(*)::text from public.shiur_play_hours where hour < now() - interval '90 days'), '1');
select md5(string_agg(f::text, ',' order by f::text)) || md5(string_agg(h::text, ',' order by h::text)) as before
  from public.shiur_play_facets f full join public.shiur_play_hours h on false \gset
select public.roll_up_shiur_audience(date '2000-01-01');
select dafsync_test.check('a second run changes nothing',
  (select md5(string_agg(f::text, ',' order by f::text)) || md5(string_agg(h::text, ',' order by h::text))
     from public.shiur_play_facets f full join public.shiur_play_hours h on false), :'before');

delete from public.partner_members where email = 'reader@example.test';
select dafsync_test.from_country(null);

do $$ begin raise notice 'ALL PLAY AUDIENCE TESTS PASSED'; end $$;
