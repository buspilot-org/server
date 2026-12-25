-- Managed mode (server#189, 20270108100000_support_access.sql): owners let
-- Buspilot support edit for 7 or 30 days; support is an editor only while a
-- grant is open, never an owner; its writes are logged for owners.
begin;
create extension if not exists pgtap with schema extensions;
select plan(54);

-- Operator 1: owner a1, editor a2, driver a3. Operator 2: owner a4.
-- s1: a support account. u9: signed in, no role.
insert into public.operator (id, slug, name, timezone) values
  ('e1890000-0000-4000-8000-000000000001', 'support-one', '{"en": "One"}', 'Asia/Tokyo'),
  ('e1890000-0000-4000-8000-000000000002', 'support-two', '{"en": "Two"}', 'Asia/Tokyo');
insert into auth.users (id) values
  ('e1890000-0000-4000-8000-0000000000a1'),
  ('e1890000-0000-4000-8000-0000000000a2'),
  ('e1890000-0000-4000-8000-0000000000a3'),
  ('e1890000-0000-4000-8000-0000000000a4'),
  ('e1890000-0000-4000-8000-0000000000f1'),
  ('e1890000-0000-4000-8000-0000000000f9');
insert into public.staff_role (operator_id, user_id, role) values
  ('e1890000-0000-4000-8000-000000000001', 'e1890000-0000-4000-8000-0000000000a1', 'owner'),
  ('e1890000-0000-4000-8000-000000000001', 'e1890000-0000-4000-8000-0000000000a2', 'editor'),
  ('e1890000-0000-4000-8000-000000000001', 'e1890000-0000-4000-8000-0000000000a3', 'driver'),
  ('e1890000-0000-4000-8000-000000000002', 'e1890000-0000-4000-8000-0000000000a4', 'owner');
insert into private.support_agent (user_id) values ('e1890000-0000-4000-8000-0000000000f1');
insert into public.vehicle (id, operator_id, name) values
  ('e1890000-0000-4000-8000-0000000000b1', 'e1890000-0000-4000-8000-000000000001', 'Bus 1'),
  ('e1890000-0000-4000-8000-0000000000b2', 'e1890000-0000-4000-8000-000000000002', 'Other bus');

create function pg_temp.as_user(p_user text) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub": "%s", "role": "authenticated"}', p_user), true)
$$;

-- =============================================================================
-- Without a grant
-- =============================================================================

-- is_support_account() (office#98): only about the signed-in user.
select ok(not has_function_privilege('anon', 'public.is_support_account()', 'execute'), 'anon cannot ask is_support_account');
set local role authenticated;
select pg_temp.as_user('e1890000-0000-4000-8000-0000000000a1');
select ok(not public.is_support_account(), 'an owner is not a support account');
select pg_temp.as_user('e1890000-0000-4000-8000-0000000000f1');
select ok(public.is_support_account(), 'the support account is one, even without a grant');
reset role;

set local role authenticated;
select pg_temp.as_user('e1890000-0000-4000-8000-0000000000f1');
select is((select count(*) from public.vehicle where operator_id = 'e1890000-0000-4000-8000-000000000001'), 0::bigint,
  'support sees nothing of an operator without a grant');
select throws_ok(
  $$ insert into public.vehicle (operator_id, name) values ('e1890000-0000-4000-8000-000000000001', 'Support bus') $$,
  '42501', null, 'nor writes to it');
select is((select count(*) from public.my_support_operators()), 0::bigint, 'and has no operators');
select throws_ok(
  $$ select public.grant_support_access('e1890000-0000-4000-8000-000000000001', 30) $$,
  '42501', null, 'support cannot grant itself access');

select pg_temp.as_user('e1890000-0000-4000-8000-0000000000a2');
select throws_ok(
  $$ select public.grant_support_access('e1890000-0000-4000-8000-000000000001', 7) $$,
  '42501', null, 'editors cannot grant access');

select pg_temp.as_user('e1890000-0000-4000-8000-0000000000a1');
select throws_ok(
  $$ select public.grant_support_access('e1890000-0000-4000-8000-000000000001', 10) $$,
  '22023', null, 'only 7 or 30 days');
select throws_ok(
  $$ select public.grant_support_access('e1890000-0000-4000-8000-000000000002', 7) $$,
  '42501', null, 'not for another operator');

-- =============================================================================
-- An owner grants 7 days
-- =============================================================================

select ok(
  (select g.valid_until between now() + interval '7 days' - interval '1 minute' and now() + interval '7 days'
     from public.grant_support_access('e1890000-0000-4000-8000-000000000001', 7) g),
  'an owner grants 7 days');
select is((select count(*) from public.my_support_operators()), 0::bigint, 'owners get no support operators');

select pg_temp.as_user('e1890000-0000-4000-8000-0000000000f1');
select is((select operator_id from public.my_support_operators()), 'e1890000-0000-4000-8000-000000000001'::uuid,
  'support now has the operator');
select is((select count(*) from public.vehicle where operator_id = 'e1890000-0000-4000-8000-000000000001'), 1::bigint,
  'and sees its vehicles');
select lives_ok(
  $$ insert into public.vehicle (id, operator_id, name) values
       ('e1890000-0000-4000-8000-0000000000b3', 'e1890000-0000-4000-8000-000000000001', 'Support bus') $$,
  'support adds a vehicle');
select lives_ok(
  $$ update public.vehicle set name = 'Bus one' where id = 'e1890000-0000-4000-8000-0000000000b1' $$,
  'and renames one');
select lives_ok(
  $$ delete from public.vehicle where id = 'e1890000-0000-4000-8000-0000000000b3' $$,
  'and removes one');
select throws_ok(
  $$ insert into public.vehicle (operator_id, name) values ('e1890000-0000-4000-8000-000000000002', 'Nope') $$,
  '42501', null, 'but nothing of another operator');
select throws_ok(
  $$ select public.set_declared_buses('e1890000-0000-4000-8000-000000000001', 9) $$,
  '42501', null, 'support is not an owner: no bus count');
select throws_ok(
  $$ select public.pause_vehicle('e1890000-0000-4000-8000-0000000000b1', current_date + 1, null) $$,
  '42501', null, 'no pauses');
select throws_ok(
  $$ select public.grant_support_access('e1890000-0000-4000-8000-000000000001', 30) $$,
  '42501', null, 'and cannot extend its own access');
select throws_ok(
  $$ update public.support_access set valid_until = now() + interval '1 year' $$,
  '42501', null, 'nor change a grant directly');
select is((select count(*) from public.support_change), 0::bigint, 'support does not read the log');
select is((select count(*) from public.staff_role), 0::bigint, 'nor the staff list');
select throws_ok(
  $$ select public.start_shift('e1890000-0000-4000-8000-0000000000b1', 'PHONE-S189-000000') $$,
  '42501', 'Buspilot support cannot drive or be crew', 'support never drives: no shift');
select throws_ok(
  $$ insert into public.vehicle_pause (operator_id, vehicle_id, paused_from) values
       ('e1890000-0000-4000-8000-000000000001', 'e1890000-0000-4000-8000-0000000000b1', current_date + 1) $$,
  '42501', null, 'nor pauses written directly');
reset role;

-- Rights helpers as support (claims only).
select pg_temp.as_user('e1890000-0000-4000-8000-0000000000f1');
select ok(private.can_edit('e1890000-0000-4000-8000-000000000001'), 'support can edit');
select ok(private.is_staff('e1890000-0000-4000-8000-000000000001'), 'support counts as staff');
select ok(not private.is_owner('e1890000-0000-4000-8000-000000000001'), 'never as owner');
select ok(private.can_book('e1890000-0000-4000-8000-000000000001'), 'support may book vehicles, like editors');
select set_config('request.jwt.claims', '', true);

-- =============================================================================
-- The log and who sees the grant
-- =============================================================================

set local role authenticated;
select pg_temp.as_user('e1890000-0000-4000-8000-0000000000a2');
insert into public.vehicle (operator_id, name) values ('e1890000-0000-4000-8000-000000000001', 'Editor bus');
select is((select count(*) from public.support_change), 0::bigint, 'editors do not read the log');
select is((select count(*) from public.support_access), 1::bigint, 'editors see the grant (for the banner)');
select pg_temp.as_user('e1890000-0000-4000-8000-0000000000a3');
select is((select count(*) from public.support_access), 1::bigint, 'drivers too');
select pg_temp.as_user('e1890000-0000-4000-8000-0000000000f9');
select is((select count(*) from public.support_access), 0::bigint, 'others do not');

select pg_temp.as_user('e1890000-0000-4000-8000-0000000000a1');
select is(
  (select array_agg(action || ':' || row_id order by id) from public.support_change where table_name = 'vehicle'),
  array['insert:e1890000-0000-4000-8000-0000000000b3', 'update:e1890000-0000-4000-8000-0000000000b1',
        'delete:e1890000-0000-4000-8000-0000000000b3'],
  'owners see support''s changes, and only support''s');
select ok(
  (select 'name' = any (columns) and user_id = 'e1890000-0000-4000-8000-0000000000f1'
     from public.support_change where action = 'update'),
  'an update names the changed columns and who');
select pg_temp.as_user('e1890000-0000-4000-8000-0000000000a4');
select is((select count(*) from public.support_change), 0::bigint, 'another operator''s owner sees none of it');

-- =============================================================================
-- Granting again, ending, expiry
-- =============================================================================

select pg_temp.as_user('e1890000-0000-4000-8000-0000000000a1');
select public.grant_support_access('e1890000-0000-4000-8000-000000000001', 30);
select is(
  (select count(*) filter (where ended_at is null)::text || '/' || count(*) from public.support_access), '1/2',
  'granting again ends the open grant and starts a new one');
select is(public.end_support_access('e1890000-0000-4000-8000-000000000001'), 1, 'an owner ends it');

select pg_temp.as_user('e1890000-0000-4000-8000-0000000000f1');
select throws_ok(
  $$ insert into public.vehicle (operator_id, name) values ('e1890000-0000-4000-8000-000000000001', 'Late bus') $$,
  '42501', null, 'after the end support cannot write');
select is((select count(*) from public.my_support_operators()), 0::bigint, 'nor has the operator');
reset role;

-- A grant whose time is up (moved into the past directly).
insert into public.support_access (operator_id, granted_at, valid_until) values
  ('e1890000-0000-4000-8000-000000000001', now() - interval '8 days', now() - interval '1 day');
set local role authenticated;
select pg_temp.as_user('e1890000-0000-4000-8000-0000000000f1');
select is((select count(*) from public.vehicle where operator_id = 'e1890000-0000-4000-8000-000000000001'), 0::bigint,
  'a grant that ran out gives nothing');
reset role;
select set_config('request.jwt.claims', '', true);

-- Writes by the team (direct SQL) are not logged.
update public.vehicle set name = 'Team bus' where id = 'e1890000-0000-4000-8000-0000000000b1';
select is((select count(*) from public.support_change where action = 'update'), 1::bigint, 'the team''s writes are not logged');

-- =============================================================================
-- More cases of the log (20270306090000_support_log_cases.sql)
-- =============================================================================

insert into public.support_access (operator_id, valid_until) values
  ('e1890000-0000-4000-8000-000000000001', now() + interval '7 days'),
  ('e1890000-0000-4000-8000-000000000002', now() + interval '7 days');
insert into public.operator_link (id, operator_id, label, url) values
  ('e1890000-0000-4000-8000-0000000000c1', 'e1890000-0000-4000-8000-000000000001', '{"en": "Link"}', 'https://example.org');
insert into public.audience (id, operator_id, name) values
  ('e1890000-0000-4000-8000-0000000000b8', 'e1890000-0000-4000-8000-000000000001', '{"en": "Group"}');
insert into public.trip_instance (id, operator_id, service_date, kind, vehicle_id, status, title) values
  ('e1890000-0000-4000-8000-0000000000c2', 'e1890000-0000-4000-8000-000000000001', current_date, 'live',
   'e1890000-0000-4000-8000-0000000000b1', 'planned', '{"en": "Trip"}');
insert into public.late_message (id, operator_id, trip_instance_id, user_id, minutes, reason, goes_out_at) values
  ('e1890000-0000-4000-8000-0000000000c3', 'e1890000-0000-4000-8000-000000000001', 'e1890000-0000-4000-8000-0000000000c2',
   'e1890000-0000-4000-8000-0000000000a3', 10, 'traffic', now() + interval '20 seconds');
insert into private.bus_screen_code (code_hash, operator_id, vehicle_id, expires_at) values
  (repeat('0', 64), 'e1890000-0000-4000-8000-000000000001', 'e1890000-0000-4000-8000-0000000000b1', now() + interval '10 minutes');

set local role authenticated;
select pg_temp.as_user('e1890000-0000-4000-8000-0000000000f1');
select lives_ok(
  $$ update public.operator_link set operator_id = 'e1890000-0000-4000-8000-000000000002'
      where id = 'e1890000-0000-4000-8000-0000000000c1' $$, 'support gives a link to the other operator');
update public.audience set id = 'e1890000-0000-4000-8000-0000000000b9' where id = 'e1890000-0000-4000-8000-0000000000b8';
select is(public.withdraw_late_message('e1890000-0000-4000-8000-0000000000c3') ->> 'status', 'not_sent', 'takes back a late message');
select is(public.revoke_bus_screen('e1890000-0000-4000-8000-0000000000b1') ->> 'status', 'none', 'and a code nobody has used');
select is(public.revoke_bus_screen('e1890000-0000-4000-8000-0000000000b1') ->> 'status', 'none', 'again: there is nothing left');

select pg_temp.as_user('e1890000-0000-4000-8000-0000000000a1');
select is(
  (select array_agg(action || ':' || row_id || ':' || columns::text) from public.support_change where table_name = 'operator_link'),
  array['update:e1890000-0000-4000-8000-0000000000c1:{operator_id}'], 'the operator that lost the link has it in the log');
select is(
  (select count(*) || ' ' || count(*) filter (where row_id = 'e1890000-0000-4000-8000-0000000000b9')
     from public.support_change where table_name = 'audience' and columns = '{id}'), '2 1', 'a changed key is in it with the new and the old one');
select is(
  (select array_agg(action || ':' || row_id || ':' || columns::text) from public.support_change where table_name = 'late_message'),
  array['update:e1890000-0000-4000-8000-0000000000c3:{ended_at,ended_how}'], 'the late message is in it');
select is(
  (select array_agg(action || ':' || row_id) from public.support_change where table_name = 'bus_screen'),
  array['delete:e1890000-0000-4000-8000-0000000000b1'], 'and the code, once, with its vehicle');
select pg_temp.as_user('e1890000-0000-4000-8000-0000000000a4');
select is(
  (select array_agg(table_name || ':' || action || ':' || columns::text) from public.support_change),
  array['operator_link:update:{operator_id}'], 'the operator that got the link has one entry too');

-- An editor's own changes stay out of it.
reset role;
insert into private.bus_screen_code (code_hash, operator_id, vehicle_id, expires_at) values
  (repeat('0', 64), 'e1890000-0000-4000-8000-000000000001', 'e1890000-0000-4000-8000-0000000000b1', now() + interval '10 minutes');
set local role authenticated;
select pg_temp.as_user('e1890000-0000-4000-8000-0000000000a2');
select public.revoke_bus_screen('e1890000-0000-4000-8000-0000000000b1');
reset role;
select set_config('request.jwt.claims', '', true);
select is((select count(*) from public.support_change where table_name = 'bus_screen'), 1::bigint, 'an editor taking back a code is not logged');

-- Every table with operator data logs support's writes, unless it is one
-- of the engine's or riders' tables, written only by triggers
-- (catalog_version, catalog_change, server#253), only by the gtfs service
-- (gtfs_feed, server#44) or only by the job that fills the weekly plan
-- (planned_shift_timetable_trip, server#429), or support cannot reach it at
-- all (crew_notice, crew_notice_read, shift_note, server#425, #427) or that a
-- person writes only for themselves (crew_push_setting, server#467), or that
-- says which posts a key of the public API made (api_notice, server#454: only
-- the engine and a trigger write it) (a new table must choose).
select is(
  (select array_agg(c.relname::text order by c.relname)
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
      and (c.relname = 'operator'
           or exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'operator_id' and not a.attisdropped))
      and not exists (select 1 from pg_trigger tg where tg.tgrelid = c.oid and tg.tgname = 'z_support_change')),
  array['alert_delivery', 'api_notice', 'boarding_event', 'catalog_change', 'catalog_version', 'crew_notice', 'crew_notice_read', 'crew_push_setting', 'follow_notice', 'gtfs_feed',
        'planned_shift_timetable_trip', 'recent_position',
        'shift_note', 'stop_event',
        'subscription', 'subscription_route', 'support_access', 'support_change', 'trip_track', 'vehicle_event', 'vehicle_state'],
  'every other table with operator data logs support''s writes');

select * from finish();
rollback;
