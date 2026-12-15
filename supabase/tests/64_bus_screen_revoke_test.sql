-- A bus screen that goes stops tracking (20270130100000_bus_screen_revoke_tracking.sql,
-- server#274): the bus's open shift stays, with its crew and trips, but
-- loses the screen's device ID, and a screen's ID tracks only while the
-- screen exists.
--
-- Fixture (operator A; operator O)
--   vehicles: B1, B2, B3 (A, sign-in), BO (O)
--   staff of A: editor E, driver D (drives B1, B2 and B3); U owner of O
--   today's trip I1 on B1
--   bus accounts: S1 (B1, revoked), S1b (B1, new screen), S2 then S2b (B2,
--   replaced), S3 (B3, staff role deleted), SO (BO, operator deleted)
begin;
create extension if not exists pgtap with schema extensions;
select plan(27);

insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values
  ('b6400000-0000-4000-8000-0000000000e1', 'e-revoke@example.test', false, '{}'),
  ('b6400000-0000-4000-8000-0000000000d1', 'd-revoke@example.test', false, '{}'),
  ('b6400000-0000-4000-8000-0000000000f1', 'u-revoke@example.test', false, '{}'),
  ('b6400000-0000-4000-8000-000000000051', 'revoke-1@bus-screen.buspilot.invalid', false, '{}'),
  ('b6400000-0000-4000-8000-000000000052', 'revoke-2@bus-screen.buspilot.invalid', false, '{}'),
  ('b6400000-0000-4000-8000-000000000053', 'revoke-3@bus-screen.buspilot.invalid', false, '{}'),
  ('b6400000-0000-4000-8000-000000000054', 'revoke-4@bus-screen.buspilot.invalid', false, '{}'),
  ('b6400000-0000-4000-8000-000000000055', 'revoke-5@bus-screen.buspilot.invalid', false, '{}'),
  ('b6400000-0000-4000-8000-000000000056', 'revoke-6@bus-screen.buspilot.invalid', false, '{}');

insert into public.operator (id, slug, name, timezone) values
  ('a6400000-0000-4000-8000-000000000001', 'bus-screen-revoke', '{"en": "A"}', 'Asia/Tokyo'),
  ('a6400000-0000-4000-8000-000000000002', 'bus-screen-revoke-o', '{"en": "O"}', 'Asia/Tokyo');
insert into public.staff_role (operator_id, user_id, role) values
  ('a6400000-0000-4000-8000-000000000001', 'b6400000-0000-4000-8000-0000000000e1', 'editor'),
  ('a6400000-0000-4000-8000-000000000001', 'b6400000-0000-4000-8000-0000000000d1', 'driver'),
  ('a6400000-0000-4000-8000-000000000002', 'b6400000-0000-4000-8000-0000000000f1', 'owner');
insert into public.vehicle (id, operator_id, name, sign_in_required, active) values
  ('a6410000-0000-4000-8000-000000000001', 'a6400000-0000-4000-8000-000000000001', 'B1', true, true),
  ('a6410000-0000-4000-8000-000000000002', 'a6400000-0000-4000-8000-000000000001', 'B2', true, true),
  ('a6410000-0000-4000-8000-000000000003', 'a6400000-0000-4000-8000-000000000001', 'B3', true, true),
  ('a6410000-0000-4000-8000-000000000004', 'a6400000-0000-4000-8000-000000000002', 'BO', true, true);
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('a6400000-0000-4000-8000-000000000001', 'b6400000-0000-4000-8000-0000000000d1', 'a6410000-0000-4000-8000-000000000001'),
  ('a6400000-0000-4000-8000-000000000001', 'b6400000-0000-4000-8000-0000000000d1', 'a6410000-0000-4000-8000-000000000002'),
  ('a6400000-0000-4000-8000-000000000001', 'b6400000-0000-4000-8000-0000000000d1', 'a6410000-0000-4000-8000-000000000003');
insert into public.trip_instance (id, operator_id, service_date, kind, vehicle_id, status, started_by, title) values
  ('a6470000-0000-4000-8000-000000000001', 'a6400000-0000-4000-8000-000000000001', (now() at time zone 'Asia/Tokyo')::date,
   'live', 'a6410000-0000-4000-8000-000000000001', 'active', 'driver', '{"en": "Tour"}');

create temporary table t (key text primary key, val jsonb);
grant all on t to authenticated, service_role;

create function pg_temp.as_user(p_id text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_id, 'role', 'authenticated')::text, true);
  select set_config('request.jwt.claim.sub', '', true);
$$;
grant execute on function pg_temp.as_user(text) to authenticated, service_role;
create function pg_temp.shift(p_key text) returns uuid language sql as $$
  select (val -> 'shift' ->> 'id')::uuid from t where key = p_key
$$;
create function pg_temp.device(p_key text) returns text language sql as $$
  select val ->> 'device_id' from t where key = p_key
$$;
grant execute on function pg_temp.shift(text), pg_temp.device(text) to authenticated, service_role;

-- Screens on B1, B2, B3 and BO.
set local role service_role;
insert into t values
  ('s1', public.attach_bus_screen('b6400000-0000-4000-8000-000000000051', 'a6410000-0000-4000-8000-000000000001', null)),
  ('s2', public.attach_bus_screen('b6400000-0000-4000-8000-000000000052', 'a6410000-0000-4000-8000-000000000002', null)),
  ('s3', public.attach_bus_screen('b6400000-0000-4000-8000-000000000053', 'a6410000-0000-4000-8000-000000000003', null)),
  ('so', public.attach_bus_screen('b6400000-0000-4000-8000-000000000056', 'a6410000-0000-4000-8000-000000000004', null));
reset role;

-- Each screen starts a shift for D (U on BO).
select pg_temp.as_user('b6400000-0000-4000-8000-000000000051');
set local role authenticated;
insert into t values ('start1', public.bus_start_shift('b6400000-0000-4000-8000-0000000000d1'));
select pg_temp.as_user('b6400000-0000-4000-8000-000000000052');
insert into t values ('start2', public.bus_start_shift('b6400000-0000-4000-8000-0000000000d1'));
select pg_temp.as_user('b6400000-0000-4000-8000-000000000053');
insert into t values ('start3', public.bus_start_shift('b6400000-0000-4000-8000-0000000000d1'));
reset role;
-- BO has no driver: an open shift with the screen's device, as it would be.
insert into public.shift (operator_id, vehicle_id, vehicle_name, tracking_device_id, started_by, bus_screen)
values ('a6400000-0000-4000-8000-000000000002', 'a6410000-0000-4000-8000-000000000004', 'BO', pg_temp.device('so'),
        'b6400000-0000-4000-8000-0000000000f1', true);

select is(
  (select array_agg(s.tracking_device_id order by s.vehicle_name) from public.shift s
    where s.id in (pg_temp.shift('start1'), pg_temp.shift('start2'), pg_temp.shift('start3'))),
  array[pg_temp.device('s1'), pg_temp.device('s2'), pg_temp.device('s3')],
  'each shift tracks with its screen''s device');
insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking)
select 'a6400000-0000-4000-8000-000000000001', pg_temp.shift('start1'), 'b6400000-0000-4000-8000-0000000000e1', 'assistant', false;

-- -----------------------------------------------------------------------------
-- Revoked in Office
-- -----------------------------------------------------------------------------

select pg_temp.as_user('b6400000-0000-4000-8000-0000000000e1');
set local role authenticated;
select is(public.revoke_bus_screen('a6410000-0000-4000-8000-000000000001') ->> 'status', 'revoked', 'an editor revokes B1''s screen');
reset role;
select ok(not exists (select 1 from auth.users where id = 'b6400000-0000-4000-8000-000000000051'), 'its account is gone');
select is(
  (select array[(s.ended_at is null)::text, coalesce(s.tracking_device_id, 'none'), s.started_by::text]
     from public.shift s where s.id = pg_temp.shift('start1')),
  array['true', 'none', 'b6400000-0000-4000-8000-0000000000d1'],
  'the shift stays open, for its driver, but no longer tracks with the screen''s device');
select is(
  (select count(*)::int from public.shift_crew c where c.shift_id = pg_temp.shift('start1') and c.left_at is null),
  2, 'its crew stays');
select is(
  (select array[t.status::text, t.vehicle_id::text] from public.trip_instance t where t.id = 'a6470000-0000-4000-8000-000000000001'),
  array['active', 'a6410000-0000-4000-8000-000000000001'], 'and the bus''s trip runs on');
select is((private.open_shift_json(pg_temp.shift('start1')) ->> 'tracking')::boolean, false, 'the shift shows as not tracking');
select is((select operator_id from public.tracking_device where device_id = pg_temp.device('s1')),
  'a6400000-0000-4000-8000-000000000001'::uuid, 'the ID stays bound to the operator (until the retention job)');

-- The revoked screen's ID cannot go on a shift again.
select pg_temp.as_user('b6400000-0000-4000-8000-0000000000d1');
set local role authenticated;
select throws_ok(
  format('select public.start_shift(%L, %L, null, true)', 'a6410000-0000-4000-8000-000000000001', pg_temp.device('s1')),
  'P0001', 'this device ID cannot be used for tracking', 'a phone that learnt the revoked screen''s ID cannot start a shift with it');
select throws_ok(
  format('select public.change_shift_vehicle(%L, %L, %L, true)', pg_temp.shift('start1'), 'a6410000-0000-4000-8000-000000000002', pg_temp.device('s1')),
  'P0001', 'this device ID cannot be used for tracking', 'or move a shift with it');
reset role;
select throws_ok(
  format('update public.shift set tracking_device_id = %L where id = %L', pg_temp.device('s1'), pg_temp.shift('start1')),
  'P0001', 'this device ID cannot be used for tracking', 'nor can anything put it back on the open shift');
-- The driver's phone tracks again by taking the shift over.
select pg_temp.as_user('b6400000-0000-4000-8000-0000000000d1');
set local role authenticated;
select is(
  public.start_shift('a6410000-0000-4000-8000-000000000001', 'PHONE-REVOKE-TEST-D1') ->> 'reason', 'vehicle_in_shift',
  'the driver''s phone finds the bus in a shift');
insert into t values ('phone', public.start_shift('a6410000-0000-4000-8000-000000000001', 'PHONE-REVOKE-TEST-D1', null, true));
reset role;
select is((select val ->> 'status' from t where key = 'phone'), 'started', 'and takes it over');
select is(
  (select array[s.tracking_device_id, s.takeover_of::text] from public.shift s where s.id = pg_temp.shift('phone')),
  array['PHONE-REVOKE-TEST-D1', pg_temp.shift('start1')::text], 'the new shift tracks with the phone');

-- A new screen on B1 takes over in turn.
set local role service_role;
insert into t values ('s1b', public.attach_bus_screen('b6400000-0000-4000-8000-000000000054', 'a6410000-0000-4000-8000-000000000001', null));
reset role;
select pg_temp.as_user('b6400000-0000-4000-8000-000000000054');
set local role authenticated;
insert into t values ('screen', public.bus_start_shift('b6400000-0000-4000-8000-0000000000d1', null, true));
reset role;
select is((select val ->> 'status' from t where key = 'screen'), 'started', 'a newly connected screen takes the shift over');
select is((select tracking_device_id from public.shift where id = pg_temp.shift('screen')), pg_temp.device('s1b'),
  'and tracks with its own device');

-- -----------------------------------------------------------------------------
-- Replaced by a new code, staff role deleted, operator deleted
-- -----------------------------------------------------------------------------

-- An ended shift of S2 first: the log keeps the device.
update public.shift set ended_at = now(), ended_how = 'by_hand' where id = pg_temp.shift('start2');
select pg_temp.as_user('b6400000-0000-4000-8000-000000000052');
set local role authenticated;
insert into t values ('start2b', public.bus_start_shift('b6400000-0000-4000-8000-0000000000d1'));
reset role;
set local role service_role;
insert into t values ('s2b', public.attach_bus_screen('b6400000-0000-4000-8000-000000000055', 'a6410000-0000-4000-8000-000000000002', null));
reset role;
select is((select tracking_device_id from public.shift where id = pg_temp.shift('start2b')), null,
  'a screen replaced by a new code: its open shift stops tracking with it');
select is((select ended_at is null from public.shift where id = pg_temp.shift('start2b')), true, 'and stays open');
select is((select tracking_device_id from public.shift where id = pg_temp.shift('start2')), pg_temp.device('s2'),
  'an ended shift keeps the device for the log');
select ok(exists (select 1 from public.tracking_device where device_id = pg_temp.device('s2b')),
  'the new screen''s device is bound');

delete from public.staff_role where user_id = 'b6400000-0000-4000-8000-000000000053';
select is((select tracking_device_id from public.shift where id = pg_temp.shift('start3')), null,
  'a screen whose staff role is deleted: the same');

select lives_ok($$delete from public.operator where id = 'a6400000-0000-4000-8000-000000000002'$$,
  'an operator with a screen in an open shift can be deleted');
select ok(not exists (select 1 from auth.users where id = 'b6400000-0000-4000-8000-000000000056'),
  'and its screen''s account goes with it');

-- A deleted bus: its open shift ends first (vehicle_end_shifts) and keeps the ID.
select pg_temp.as_user('b6400000-0000-4000-8000-000000000055');
set local role authenticated;
insert into t values ('start2c', public.bus_start_shift('b6400000-0000-4000-8000-0000000000d1', null, true));
reset role;
select is((select tracking_device_id from public.shift where id = pg_temp.shift('start2c')), pg_temp.device('s2b'),
  'the new screen on B2 takes the shift over');
delete from public.vehicle where id = 'a6410000-0000-4000-8000-000000000002';
select is(
  (select array[(s.ended_at is not null)::text, s.tracking_device_id] from public.shift s where s.id = pg_temp.shift('start2c')),
  array['true', pg_temp.device('s2b')], 'a deleted bus ends its shift, which keeps the ID for the log');
select ok(not exists (select 1 from auth.users where id = 'b6400000-0000-4000-8000-000000000055'),
  'and its screen''s account goes');

-- An open shift left with a gone screen's ID (from before this change) can still end.
alter table public.shift disable trigger shift_bus_screen_device_check;
update public.shift set tracking_device_id = pg_temp.device('s3') where id = pg_temp.shift('start3');
alter table public.shift enable trigger shift_bus_screen_device_check;
select lives_ok(
  format('update public.shift set ended_at = now(), ended_how = %L where id = %L', 'by_hand', pg_temp.shift('start3')),
  'a shift with a gone screen''s ID still ends');

select * from finish();
rollback;
