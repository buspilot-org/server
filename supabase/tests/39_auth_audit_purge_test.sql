-- Supabase Auth's audit log is purged after 30 days (server#145,
-- 20261225100000_auth_audit_purge.sql).
begin;
create extension if not exists pgtap with schema extensions;
select plan(3);

insert into auth.audit_log_entries (instance_id, id, payload, created_at, ip_address) values
  ('00000000-0000-0000-0000-000000000000', 'f9a00000-0000-4000-8000-000000000001',
   '{"action":"token_refreshed","actor_id":"f9a00000-0000-4000-8000-0000000000aa"}', now() - interval '31 days', ''),
  ('00000000-0000-0000-0000-000000000000', 'f9a00000-0000-4000-8000-000000000002',
   '{"action":"token_refreshed","actor_id":"f9a00000-0000-4000-8000-0000000000aa"}', now() - interval '29 days', ''),
  ('00000000-0000-0000-0000-000000000000', 'f9a00000-0000-4000-8000-000000000003',
   '{"action":"user_signedup","actor_id":"f9a00000-0000-4000-8000-0000000000bb"}', now() - interval '1 hour', '');

select lives_ok($$ select private.purge_expired_data() $$, 'the purge may delete from the auth audit log');
select is((select count(*)::int from auth.audit_log_entries where id = 'f9a00000-0000-4000-8000-000000000001'), 0, 'older than 30 days: deleted');
select is((select count(*)::int from auth.audit_log_entries where id in ('f9a00000-0000-4000-8000-000000000002', 'f9a00000-0000-4000-8000-000000000003')), 2, 'newer rows stay');

select * from finish();
rollback;
