-- Rollback for 20261224150000_play_audience.sql.
--
-- Run this, then run 20261129200000_shiur_plays.sql again: that puts
-- record_play() (fifteen arguments) and roll_up_shiur_plays() back as they
-- were. Until it has run, plays are not counted and the hourly roll-up fails.
drop function if exists public.partner_audience(text, date, date, text);
drop function if exists public.record_play(uuid, text, text, integer, text, text, text, text, text, boolean, text, integer, integer, integer, text, text);
drop function if exists public.roll_up_shiur_audience(date);
drop function if exists public.shiur_named_countries(date);
drop table if exists public.shiur_play_facets;
drop table if exists public.shiur_play_hours;
alter table public.shiur_plays drop column if exists device;
alter table public.shiur_plays drop column if exists country;
