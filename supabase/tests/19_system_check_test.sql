-- System check (20261205100000_system_check.sql):
-- tracking_shift_open() for the crew app's background service (server#33),
-- shift_check and record_shift_check() for the crew's check result
-- (server#31). Uses the demo operator from seed.sql plus a second operator.
begin;
create extension if not exists pgtap with schema extensions;
select plan(31);

insert into auth.users (id, email, is_anonymous) values
  ('e1900000-0000-4000-8000-000000000001', 'editor-check@example.test', false),
  ('e1900000-0000-4000-8000-000000000002', 'driver-check@example.test', false),
  ('e1900000-0000-4000-8000-000000000003', 'assistant-check@example.test', false),
  ('e1900000-0000-4000-8000-000000000004', 'other-driver-check@example.test', false),
  ('e1900000-0000-4000-8000-000000000005', 'other-op-check@example.test', false);

insert into public.operator (id, slug, name) values
  ('e1900000-0000-4000-8000-0000000000f1', 'other-check-test', '{"en": "Other"}');

insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e1900000-0000-4000-8000-000000000001', 'editor'),
  ('d0000000-0000-4000-8000-000000000001', 'e1900000-0000-4000-8000-000000000002', 'driver'),
  ('d0000000-0000-4000-8000-000000000001', 'e1900000-0000-4000-8000-000000000003', 'driver'),
  ('d0000000-0000-4000-8000-000000000001', 'e1900000-0000-4000-8000-000000000004', 'driver'),
  ('e1900000-0000-4000-8000-0000000000f1', 'e1900000-0000-4000-8000-000000000005', 'owner');

insert into public.vehicle (id, operator_id, name, sign_in_required) values
  ('c1900000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', '5号車', true),
  ('c1900000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000001', '6号車', true);

-- An open shift tracking with phone A (driver + assistant), and an ended
-- one that tracked with phone B.
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, tracking_device_id, started_by) values
  ('a1900000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', 'c1900000-0000-4000-8000-000000000001', '5号車',
   'bpv-0123456789abcdef0123456789abcdef', 'e1900000-0000-4000-8000-000000000002');
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, tracking_device_id, started_by, started_at, ended_at, ended_how) values
  ('a1900000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000001', 'c1900000-0000-4000-8000-000000000002', '6号車',
   'bpv-fedcba9876543210fedcba9876543210', 'e1900000-0000-4000-8000-000000000004', now() - interval '2 hours', now() - interval '1 hour', 'automatic');
insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking) values
  ('d0000000-0000-4000-8000-000000000001', 'a1900000-0000-4000-8000-000000000001', 'e1900000-0000-4000-8000-000000000002', 'driver', true),
  ('d0000000-0000-4000-8000-000000000001', 'a1900000-0000-4000-8000-000000000001', 'e1900000-0000-4000-8000-000000000003', 'assistant', false);
insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking, joined_at, left_at) values
  ('d0000000-0000-4000-8000-000000000001', 'a1900000-0000-4000-8000-000000000002', 'e1900000-0000-4000-8000-000000000004', 'driver', true,
   now() - interval '2 hours', now() - interval '1 hour');

-- tracking_shift_open ---------------------------------------------------------
select ok(has_function_privilege('anon', 'public.tracking_shift_open(text)', 'execute'), 'anon can ask (background service, publishable key only)');

set local role anon;
select is(public.tracking_shift_open('bpv-0123456789abcdef0123456789abcdef'), true, 'open shift with this phone: true');
select is(public.tracking_shift_open('bpv-fedcba9876543210fedcba9876543210'), false, 'its shift ended: false');
select is(public.tracking_shift_open('bpv-00000000000000000000000000000000'), false, 'unknown phone: false');
select is(public.tracking_shift_open('short'), false, 'not a shift phone ID: false');
select is(public.tracking_shift_open(null), false, 'null: false');
select is(public.tracking_shift_open(repeat('a', 500)), false, 'too long: false');
reset role;

update public.shift set ended_at = now(), ended_how = 'by_hand' where id = 'a1900000-0000-4000-8000-000000000001';
set local role anon;
select is(public.tracking_shift_open('bpv-0123456789abcdef0123456789abcdef'), false, 'ended by hand (or in Office): false at once');
reset role;
update public.shift set ended_at = null, ended_how = null where id = 'a1900000-0000-4000-8000-000000000001';

-- record_shift_check: who may ----------------------------------------------------
select ok(not has_function_privilege('anon', 'public.record_shift_check(uuid, jsonb)', 'execute'), 'anon cannot record a check');
select ok(not has_table_privilege('authenticated', 'public.shift_check', 'insert'), 'staff cannot write shift_check directly');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1900000-0000-4000-8000-000000000004", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.record_shift_check('a1900000-0000-4000-8000-000000000001', '{"v": 1, "status": "ok", "items": {"location": "ok"}}') $$,
  '42501', null, 'a driver not on the shift cannot record its check'
);
select set_config('request.jwt.claims', '{"sub": "e1900000-0000-4000-8000-000000000005", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.record_shift_check('a1900000-0000-4000-8000-000000000001', '{"v": 1, "status": "ok", "items": {"location": "ok"}}') $$,
  '42501', null, 'staff of another operator cannot'
);
select set_config('request.jwt.claims', '{"sub": "e1900000-0000-4000-8000-000000000004", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.record_shift_check('a1900000-0000-4000-8000-000000000002', '{"v": 1, "status": "ok", "items": {"location": "ok"}}') $$,
  '42501', null, 'a crew member who left cannot record a check'
);

-- record_shift_check: results ------------------------------------------------------
select set_config('request.jwt.claims', '{"sub": "e1900000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
select is(
  (public.record_shift_check('a1900000-0000-4000-8000-000000000001',
    '{"v": 1, "status": "warn", "items": {"location": "ok", "connection": "ok", "battery": "warn", "received": "ok", "trip": "ok", "riders": "ok"}, "first": "battery"}'
  ))->>'status',
  'warn', 'the driver records a check with one warning'
);
select is(
  (select result->>'first' from public.shift_check where shift_id = 'a1900000-0000-4000-8000-000000000001'),
  'battery', 'the crew can read their shift''s check'
);

select set_config('request.jwt.claims', '{"sub": "e1900000-0000-4000-8000-000000000003", "role": "authenticated"}', true);
select is(
  (public.record_shift_check('a1900000-0000-4000-8000-000000000001',
    '{"v": 1, "status": "ok", "items": {"connection": "ok", "riders": "ok", "location": "skipped"}, "first": null}'
  ))->>'status',
  'ok', 'the assistant records a check (crew mode: some checks skipped); it replaces the previous one'
);
select is((select count(*)::int from public.shift_check where shift_id = 'a1900000-0000-4000-8000-000000000001'), 1, 'one row per shift');
select is(
  (select checked_by from public.shift_check where shift_id = 'a1900000-0000-4000-8000-000000000001'),
  'e1900000-0000-4000-8000-000000000003'::uuid, 'who ran it'
);

select throws_ok(
  $$ select public.record_shift_check('a1900000-0000-4000-8000-000000000001', '{"v": 1, "status": "ok", "items": {"battery": "warn"}}') $$,
  '22023', null, '"ok" with a warning is refused'
);
select throws_ok(
  $$ select public.record_shift_check('a1900000-0000-4000-8000-000000000001', '{"v": 1, "status": "ok", "items": {"gps": "ok"}}') $$,
  '22023', null, 'unknown checks are refused'
);
select throws_ok(
  $$ select public.record_shift_check('a1900000-0000-4000-8000-000000000001', '{"v": 1, "status": "ok", "items": {"location": "Allow location!"}}') $$,
  '22023', null, 'text instead of a status code is refused'
);
select throws_ok(
  $$ select public.record_shift_check('a1900000-0000-4000-8000-000000000001', '{"v": 1, "status": "ok", "items": {}, "note": "hi"}') $$,
  '22023', null, 'unknown keys are refused'
);
select throws_ok(
  $$ select public.record_shift_check('a1900000-0000-4000-8000-000000000001', '{"v": 1, "status": "warn", "items": {"trip": "warn"}, "first": "riders"}') $$,
  '22023', null, '"first" must be one of the items'
);

select throws_ok(
  $$ select public.record_shift_check('a1900000-0000-4000-8000-000000000001', '{"status": "ok", "items": {}}') $$,
  '22023', null, 'a result without "v" is refused'
);
select throws_ok(
  $$ select public.record_shift_check('a1900000-0000-4000-8000-000000000001', '{"v": 1, "status": "ok"}') $$,
  '22023', null, 'a result without "items" is refused'
);
select throws_ok(
  $$ select public.record_shift_check('a1900000-0000-4000-8000-000000000001', '{"v": 1, "items": {}}') $$,
  '22023', null, 'a result without "status" is refused'
);

-- Readers ---------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub": "e1900000-0000-4000-8000-000000000001", "role": "authenticated"}', true);
select is((select count(*)::int from public.shift_check where shift_id = 'a1900000-0000-4000-8000-000000000001'), 1, 'editors read checks of their operator');
select set_config('request.jwt.claims', '{"sub": "e1900000-0000-4000-8000-000000000004", "role": "authenticated"}', true);
select is((select count(*)::int from public.shift_check), 0, 'other drivers do not');
select set_config('request.jwt.claims', '{"sub": "e1900000-0000-4000-8000-000000000005", "role": "authenticated"}', true);
select is((select count(*)::int from public.shift_check), 0, 'other operators do not');
reset role;

-- An ended shift: no new check; deleting the shift deletes its check.
update public.shift set ended_at = now(), ended_how = 'by_hand' where id = 'a1900000-0000-4000-8000-000000000001';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1900000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.record_shift_check('a1900000-0000-4000-8000-000000000001', '{"v": 1, "status": "ok", "items": {"location": "ok"}}') $$,
  '22023', null, 'no check after the shift ended'
);
reset role;
delete from public.shift where id = 'a1900000-0000-4000-8000-000000000001';
select is((select count(*)::int from public.shift_check where shift_id = 'a1900000-0000-4000-8000-000000000001'), 0, 'deleted with the shift (retention)');

select * from finish();
rollback;
