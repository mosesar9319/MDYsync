-- Rollback for 20261130100000_partner_dashboard.sql.
drop function if exists public.partner_report(text, date, date);
drop function if exists public.my_partner();
drop function if exists public.partner_maggidim(text);
drop table if exists public.partner_members;
