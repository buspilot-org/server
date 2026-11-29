-- Shifts, crew, checklists (20261130100000_shifts.sql, server#27): RLS,
-- start/takeover/end/join, the alcohol check template, the checklist gate
-- and retention.
--
-- Fixture
--   operator S; operator O (another tenant)
--   staff of S: owner OW, editor E, drivers D1 ("Tanaka", drives V1, V2),
--   D2 (drives V1, V4), D3 (drives V4), A (driver role, assistant)
--   rider R (anonymous)
--   vehicles of S: V1 and V4 (sign-in), V2 (no sign-in, tracker TRK-0002);
--   vehicles of O: VO (tracker TRK-OTHER…), VO2 (sign-in); owner DO of O
begin;
create extension if not exists pgtap with schema extensions;
select plan(93);

insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values
  ('b1400000-0000-4000-8000-0000000000a1', 'owner-s@example.test', false, '{}'),
  ('b1400000-0000-4000-8000-0000000000e1', 'editor-s@example.test', false, '{}'),
  ('b1400000-0000-4000-8000-0000000000d1', 'd1-s@example.test', false, '{}'),
  ('b1400000-0000-4000-8000-0000000000d2', 'd2-s@example.test', false, '{}'),
  ('b1400000-0000-4000-8000-0000000000d3', 'd3-s@example.test', false, '{}'),
  ('b1400000-0000-4000-8000-0000000000c1', 'a-s@example.test', false, '{}'),
  ('b1400000-0000-4000-8000-0000000000f1', null, true, '{}'),
  ('b1400000-0000-4000-8000-0000000000d9', 'd-o@example.test', false, '{}');
insert into public.device (id) values ('b1400000-0000-4000-8000-0000000000f1');

insert into public.operator (id, slug, name) values
  ('a1400000-0000-4000-8000-000000000001', 'shift-test', '{"en": "S"}'),
  ('a1400000-0000-4000-8000-000000000002', 'shift-test-other', '{"en": "O"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('a1400000-0000-4000-8000-000000000001', 'b1400000-0000-4000-8000-0000000000a1', 'owner'),
  ('a1400000-0000-4000-8000-000000000001', 'b1400000-0000-4000-8000-0000000000e1', 'editor'),
  ('a1400000-0000-4000-8000-000000000001', 'b1400000-0000-4000-8000-0000000000d1', 'driver'),
  ('a1400000-0000-4000-8000-000000000001', 'b1400000-0000-4000-8000-0000000000d2', 'driver'),
  ('a1400000-0000-4000-8000-000000000001', 'b1400000-0000-4000-8000-0000000000d3', 'driver'),
  ('a1400000-0000-4000-8000-000000000001', 'b1400000-0000-4000-8000-0000000000c1', 'driver'),
  ('a1400000-0000-4000-8000-000000000002', 'b1400000-0000-4000-8000-0000000000d9', 'owner');
insert into public.staff_profile (user_id, display_name) values
  ('b1400000-0000-4000-8000-0000000000d1', 'Tanaka');
insert into public.vehicle (id, operator_id, name, traccar_device_id, sign_in_required) values
  ('a1410000-0000-4000-8000-000000000001', 'a1400000-0000-4000-8000-000000000001', 'V1', null, true),
  ('a1410000-0000-4000-8000-000000000002', 'a1400000-0000-4000-8000-000000000001', 'V2', 'TRK-0002-000000000', false),
  ('a1410000-0000-4000-8000-000000000004', 'a1400000-0000-4000-8000-000000000001', 'V4', null, true),
  ('a1410000-0000-4000-8000-000000000003', 'a1400000-0000-4000-8000-000000000002', 'VO', 'TRK-OTHER-00000000', false),
  ('a1410000-0000-4000-8000-000000000005', 'a1400000-0000-4000-8000-000000000002', 'VO2', null, true);
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('a1400000-0000-4000-8000-000000000001', 'b1400000-0000-4000-8000-0000000000d1', 'a1410000-0000-4000-8000-000000000001'),
  ('a1400000-0000-4000-8000-000000000001', 'b1400000-0000-4000-8000-0000000000d1', 'a1410000-0000-4000-8000-000000000002'),
  ('a1400000-0000-4000-8000-000000000001', 'b1400000-0000-4000-8000-0000000000d2', 'a1410000-0000-4000-8000-000000000001'),
  ('a1400000-0000-4000-8000-000000000001', 'b1400000-0000-4000-8000-0000000000d2', 'a1410000-0000-4000-8000-000000000004'),
  ('a1400000-0000-4000-8000-000000000001', 'b1400000-0000-4000-8000-0000000000d3', 'a1410000-0000-4000-8000-000000000004');
insert into public.planned_shift (id, operator_id, service_date, user_id, vehicle_id, starts_at, ends_at) values
  ('a1420000-0000-4000-8000-000000000001', 'a1400000-0000-4000-8000-000000000001', current_date,
   'b1400000-0000-4000-8000-0000000000d1', 'a1410000-0000-4000-8000-000000000001', now(), now() + interval '4 hours'),
  ('a1420000-0000-4000-8000-000000000002', 'a1400000-0000-4000-8000-000000000002', current_date,
   null, 'a1410000-0000-4000-8000-000000000003', now(), now() + interval '4 hours');

create temporary table t (key text primary key, val jsonb);
grant all on t to authenticated;

-- Answers by item key, as the app would build them from the item IDs.
create function pg_temp.answers(p_moment public.checklist_moment, p_detected boolean, p_skip text default null)
returns jsonb language sql as $$
  select jsonb_object_agg(i.id::text, case i.key
           when 'checked_by' then '"Manager Sato"'::jsonb
           when 'method' then '"video"'::jsonb
           when 'detector' then '"Model X"'::jsonb
           when 'reading' then '0.0'::jsonb
           when 'alcohol_detected' then to_jsonb(p_detected)
           else '"none"'::jsonb end)
    from public.checklist_item i
    join public.checklist c on c.id = i.checklist_id
   where c.operator_id = 'a1400000-0000-4000-8000-000000000001' and c.moment = p_moment
     and i.key is distinct from p_skip
$$;
create function pg_temp.list(p_moment public.checklist_moment) returns uuid language sql as $$
  select id from public.checklist where operator_id = 'a1400000-0000-4000-8000-000000000001' and moment = p_moment
$$;
grant execute on function pg_temp.answers(public.checklist_moment, boolean, text), pg_temp.list(public.checklist_moment) to authenticated;


-- -----------------------------------------------------------------------------
-- Vehicle sign-in setting
-- -----------------------------------------------------------------------------

select is(
  (select column_default from information_schema.columns
    where table_schema = 'public' and table_name = 'vehicle' and column_name = 'sign_in_required'),
  'true', 'vehicles require sign-in by default'
);

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select throws_ok(
  $$update public.vehicle set sign_in_required = false where id = 'a1410000-0000-4000-8000-000000000004'$$,
  '42501', null, 'an editor cannot switch sign-in off'
);
select lives_ok(
  $$update public.vehicle set name = 'V4' where id = 'a1410000-0000-4000-8000-000000000004'$$,
  'an editor still edits the vehicle otherwise'
);
select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select lives_ok(
  $$update public.vehicle set sign_in_required = false where id = 'a1410000-0000-4000-8000-000000000004'$$,
  'an owner switches sign-in off'
);
select lives_ok(
  $$update public.vehicle set sign_in_required = true where id = 'a1410000-0000-4000-8000-000000000004'$$,
  '… and on again'
);
select lives_ok(
  $$update public.operator set shift_end_margin_minutes = 45 where id = 'a1400000-0000-4000-8000-000000000001'$$,
  'an owner sets the shift end margin'
);

-- -----------------------------------------------------------------------------
-- Start, conflict, takeover
-- -----------------------------------------------------------------------------

select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000d3", "role": "authenticated"}', true);
select throws_ok(
  $$select public.start_shift('a1410000-0000-4000-8000-000000000001', 'PHONE-D3-000000000')$$,
  '42501', null, 'a driver cannot start a shift on a vehicle they do not drive'
);

select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select throws_ok(
  $$select public.start_shift('a1410000-0000-4000-8000-000000000003', 'PHONE-D1-000000000')$$,
  '42501', null, 'nor on another operator''s vehicle'
);
select throws_ok(
  $$select public.start_shift('a1410000-0000-4000-8000-000000000001', 'x')$$,
  '22023', null, 'an invalid device ID is refused'
);
select throws_ok(
  $$select public.start_shift('a1410000-0000-4000-8000-000000000001', '23273424')$$,
  '22023', null, 'a short (guessable) device ID is refused for a shift phone'
);
select throws_ok(
  $$select public.start_shift('a1410000-0000-4000-8000-000000000001', 'TRK-0002-000000000')$$,
  'P0001', 'this device ID cannot be used for tracking', 'another vehicle''s tracker ID is refused'
);
select throws_ok(
  $$select public.start_shift('a1410000-0000-4000-8000-000000000001', 'TRK-OTHER-00000000')$$,
  'P0001', 'this device ID cannot be used for tracking', 'another operator''s tracker ID is refused'
);
select throws_ok(
  $$select public.start_shift('a1410000-0000-4000-8000-000000000001', 'PHONE-D1-000000000', 'a1420000-0000-4000-8000-000000000002')$$,
  '22023', null, 'another operator''s planned shift is refused'
);

insert into t select 's1', public.start_shift('a1410000-0000-4000-8000-000000000001', 'PHONE-D1-000000000', 'a1420000-0000-4000-8000-000000000001');
select is((select val ->> 'status' from t where key = 's1'), 'started', 'D1 starts a shift on V1');
select is((select val -> 'shift' ->> 'tracking' from t where key = 's1'), 'true', '… with tracking');
select is((select val -> 'shift' ->> 'tracking_device_id' from t where key = 's1'), 'PHONE-D1-000000000', '… from their phone');
select is((select val -> 'shift' ->> 'planned_shift_id' from t where key = 's1'), 'a1420000-0000-4000-8000-000000000001', '… following the plan');
select is(
  (public.start_shift('a1410000-0000-4000-8000-000000000001', 'PHONE-D1-000000000') ->> 'status'),
  'already_started', 'starting again is a retry'
);

select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);
insert into t select 'c1', public.start_shift('a1410000-0000-4000-8000-000000000001', 'PHONE-D2-000000000');
select is((select val ->> 'status' from t where key = 'c1'), 'conflict', 'V1 is in a shift: conflict');
select is((select val ->> 'reason' from t where key = 'c1'), 'vehicle_in_shift', '… because of the vehicle');
select is((select val -> 'open_shift' ->> 'driver_name' from t where key = 'c1'), 'Tanaka', '… with Tanaka');
select is(
  (select val -> 'open_shift' ->> 'id' from t where key = 'c1'),
  (select val -> 'shift' ->> 'id' from t where key = 's1'), '… naming the open shift'
);
select is(
  (select count(*)::int from public.shift where vehicle_id = 'a1410000-0000-4000-8000-000000000001' and ended_at is null),
  0, 'D2 does not see D1''s shift (RLS)'
);

insert into t select 's2', public.start_shift('a1410000-0000-4000-8000-000000000001', 'PHONE-D2-000000000', null, true);
select is((select val ->> 'status' from t where key = 's2'), 'started', 'D2 takes over');
select is(
  (select val -> 'shift' ->> 'takeover_of' from t where key = 's2'),
  (select val -> 'shift' ->> 'id' from t where key = 's1'), '… and the handover is logged'
);

insert into t select 'c2', public.start_shift('a1410000-0000-4000-8000-000000000004', 'PHONE-D2-000000000');
select is((select val ->> 'reason' from t where key = 'c2'), 'device_in_shift', 'a phone tracks for one vehicle at a time');

-- Another operator cannot use S's phones, whether they are in a shift or not.
select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000d9", "role": "authenticated"}', true);
select throws_ok(
  $$select public.start_shift('a1410000-0000-4000-8000-000000000005', 'PHONE-D1-000000000')$$,
  'P0001', 'this device ID cannot be used for tracking', 'another operator cannot claim a phone (not in a shift now)'
);
select throws_ok(
  $$select public.start_shift('a1410000-0000-4000-8000-000000000005', 'PHONE-D2-000000000', null, true)$$,
  'P0001', 'this device ID cannot be used for tracking', '… nor take over one that is (same error: no presence oracle)'
);
select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000d3", "role": "authenticated"}', true);
select throws_ok(
  $$select public.start_shift('a1410000-0000-4000-8000-000000000004', 'PHONE-D2-000000000', null, true)$$,
  '42501', null, 'taking over a phone''s shift needs the right to drive that shift''s vehicle'
);
reset role;
select is(
  (select operator_id from public.tracking_device where device_id = 'PHONE-D1-000000000'),
  'a1400000-0000-4000-8000-000000000001'::uuid, 'the first shift bound the phone to its operator'
);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);

reset role;
select is(
  (select ended_how::text from public.shift where id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 's1')),
  'takeover', 'the old shift ended by takeover'
);
select is(
  (select ended_by from public.shift where id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 's1')),
  'b1400000-0000-4000-8000-0000000000d2'::uuid, '… by D2'
);
select is(
  (select count(*)::int from public.shift_crew
    where shift_id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 's1') and left_at is not null),
  1, '… and its crew left'
);
select throws_ok(
  $$insert into public.shift (operator_id, vehicle_id, vehicle_name) values
    ('a1400000-0000-4000-8000-000000000001', 'a1410000-0000-4000-8000-000000000001', 'V1')$$,
  '23505', null, 'the database allows one open shift per vehicle'
);

-- No sign-in vehicle: the driver checks in without tracking.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
insert into t select 's3', public.start_shift('a1410000-0000-4000-8000-000000000002', 'PHONE-D1-000000000');
select is((select val ->> 'status' from t where key = 's3'), 'started', 'D1 checks in on V2 (no sign-in)');
select is((select val -> 'shift' ->> 'tracking' from t where key = 's3'), 'false', '… without tracking: the tracker sends');

-- -----------------------------------------------------------------------------
-- Crew, RLS
-- -----------------------------------------------------------------------------

select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000c1", "role": "authenticated"}', true);
select is(
  (public.join_shift((select (val -> 'shift' ->> 'id')::uuid from t where key = 's3')) ->> 'status'),
  'joined', 'A joins the V2 shift as an assistant'
);
select is(
  (select role::text || '/' || tracking::text from public.shift_crew where user_id = 'b1400000-0000-4000-8000-0000000000c1'),
  'assistant/false', '… without tracking'
);
select is((select count(*)::int from public.shift), 1, 'A sees only the shift they are on');
select throws_ok(
  format('select public.join_shift(%L)', (select val -> 'shift' ->> 'id' from t where key = 's1')),
  'P0001', 'the shift has ended', 'nobody joins an ended shift'
);
select throws_ok(
  $$insert into public.shift (operator_id, vehicle_id, vehicle_name) values
    ('a1400000-0000-4000-8000-000000000001', 'a1410000-0000-4000-8000-000000000004', 'V4')$$,
  '42501', null, 'staff cannot write shifts directly'
);

select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select is((select count(*)::int from public.shift), 2, 'D1 sees their two shifts');
select is((select count(*)::int from public.shift_crew), 2, 'D1 sees only their own crew rows');
select is((select count(*)::int from public.planned_shift), 1, 'D1 sees their planned shift');

select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);
select is((select count(*)::int from public.shift), 1, 'D2 sees their one shift');
select is((select count(*)::int from public.planned_shift), 0, 'D2 sees no planned shift of others');

select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select is((select count(*)::int from public.shift), 3, 'the editor sees every shift of the operator');
select is((select count(*)::int from public.shift_crew), 4, '… and every crew row');
select is((select count(*)::int from public.planned_shift), 1, '… and only their operator''s plans');

select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000f1", "role": "authenticated"}', true);
select is(
  (select count(*)::int from public.shift) + (select count(*)::int from public.shift_crew)
    + (select count(*)::int from public.checklist) + (select count(*)::int from public.planned_shift),
  0, 'a rider sees no shifts, crew, plans or checklists'
);
reset role;
set local role anon;
select throws_ok($$select count(*) from public.shift$$, '42501', null, 'anon cannot read shifts');
select throws_ok(
  $$select public.start_shift('a1410000-0000-4000-8000-000000000001', 'PHONE-X-0000000000')$$,
  '42501', null, 'anon cannot start a shift'
);
reset role;

-- -----------------------------------------------------------------------------
-- End
-- -----------------------------------------------------------------------------

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000c1", "role": "authenticated"}', true);
select is(
  (public.end_shift((select (val -> 'shift' ->> 'id')::uuid from t where key = 's3')) ->> 'status'),
  'left', 'an assistant leaves; the shift stays open'
);
select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000d3", "role": "authenticated"}', true);
select throws_ok(
  format('select public.end_shift(%L)', (select val -> 'shift' ->> 'id' from t where key = 's2')),
  '42501', null, 'staff not on the crew cannot end a shift'
);
select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);
select is(
  (public.end_shift((select (val -> 'shift' ->> 'id')::uuid from t where key = 's2')) ->> 'status'),
  'ended', 'the driver ends the shift'
);
select is(
  (public.end_shift((select (val -> 'shift' ->> 'id')::uuid from t where key = 's2')) ->> 'status'),
  'already_ended', 'ending again changes nothing'
);
reset role;
select is(
  (select ended_how::text from public.shift where id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 's2')),
  'by_hand', 'ended by hand'
);

-- -----------------------------------------------------------------------------
-- Checklists: alcohol check template and the start gate
-- -----------------------------------------------------------------------------

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select throws_ok(
  $$select public.create_alcohol_check_template('a1400000-0000-4000-8000-000000000001')$$,
  '42501', null, 'a driver cannot create checklists'
);
select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select is(
  cardinality(public.create_alcohol_check_template('a1400000-0000-4000-8000-000000000001')),
  2, 'the alcohol check template makes a shift-start and a shift-end checklist'
);
select is(
  cardinality(public.create_alcohol_check_template('a1400000-0000-4000-8000-000000000001')),
  0, '… once'
);
select is(
  (select string_agg(i.key, ',' order by i.position) from public.checklist_item i
     join public.checklist c on c.id = i.checklist_id where c.moment = 'shift_start'),
  'checked_by,method,detector,reading,alcohol_detected,instructions', '… with the police guidance fields'
);

select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
insert into t select 'g1', public.start_shift('a1410000-0000-4000-8000-000000000001', 'PHONE-D1-000000000');
select is((select val ->> 'status' from t where key = 'g1'), 'checklists_required', 'the shift-start alcohol check is required');
select is(
  (select val -> 'checklists' ->> 0 from t where key = 'g1'), pg_temp.list('shift_start')::text, '… naming the checklist'
);

select throws_ok(
  $$select public.submit_checklist(pg_temp.list('shift_start'), 'a1410000-0000-4000-8000-000000000001', pg_temp.answers('shift_start', false, 'detector'))$$,
  '22023', null, 'a required answer is missing'
);
select throws_ok(
  $$select public.submit_checklist(pg_temp.list('shift_start'), 'a1410000-0000-4000-8000-000000000001',
      pg_temp.answers('shift_start', false) || jsonb_build_object(gen_random_uuid()::text, true))$$,
  '22023', null, 'an answer for an unknown item'
);
select throws_ok(
  $$select public.submit_checklist(pg_temp.list('shift_start'), 'a1410000-0000-4000-8000-000000000001',
      pg_temp.answers('shift_start', false) || jsonb_build_object(
        (select id::text from public.checklist_item where key = 'method' and checklist_id = pg_temp.list('shift_start')), 'fax'))$$,
  '22023', null, 'a choice outside the options'
);
select throws_ok(
  $$select public.submit_checklist(pg_temp.list('shift_end'), 'a1410000-0000-4000-8000-000000000001', pg_temp.answers('shift_end', false))$$,
  '22023', null, 'a shift-end check needs a shift'
);

insert into t select 'r1', public.submit_checklist(pg_temp.list('shift_start'), 'a1410000-0000-4000-8000-000000000001', pg_temp.answers('shift_start', true), null, null, 'PHONE-D1-000000000');
select is((select val ->> 'blocking_failed' from t where key = 'r1'), 'true', 'alcohol detected: the check fails and blocks');
select is(
  (public.start_shift('a1410000-0000-4000-8000-000000000001', 'PHONE-D1-000000000') ->> 'status'),
  'blocked', 'the shift cannot start'
);

insert into t select 'r2', public.submit_checklist(pg_temp.list('shift_start'), 'a1410000-0000-4000-8000-000000000001', pg_temp.answers('shift_start', false), null, null, 'PHONE-D1-000000000');
select is((select val ->> 'passed' from t where key = 'r2'), 'true', 'a new check passes');
select is(
  (public.start_shift('a1410000-0000-4000-8000-000000000001', 'PHONE-D1-000000000') ->> 'status'),
  'blocked', '… but the failure holds until an owner or editor confirms it'
);
select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select lives_ok(
  format('select public.confirm_checklist_record(%L)', (select val ->> 'id' from t where key = 'r1')),
  'the editor confirms the failed check'
);
select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
insert into t select 's4', public.start_shift('a1410000-0000-4000-8000-000000000001', 'PHONE-D1-000000000');
select is((select val ->> 'status' from t where key = 's4'), 'started', 'the shift starts');
select is(
  (select shift_id::text from public.checklist_record where id = (select (val ->> 'id')::uuid from t where key = 'r2')),
  (select val -> 'shift' ->> 'id' from t where key = 's4'), 'the passing check is linked to the shift'
);
select is(
  (select vehicle_name || '/' || user_name || '/' || template from public.checklist_record where id = (select (val ->> 'id')::uuid from t where key = 'r2')),
  'V1/Tanaka/alcohol_check', 'the record keeps vehicle, driver and template'
);
select is((select count(*)::int from public.checklist_record), 2, 'D1 sees their own records');
select throws_ok(
  $$select public.submit_checklist(pg_temp.list('shift_start'), 'a1410000-0000-4000-8000-000000000001',
      pg_temp.answers('shift_start', false) || jsonb_build_object(
        (select id::text from public.checklist_item where key = 'detector' and checklist_id = pg_temp.list('shift_start')), '  '))$$,
  '22023', null, 'a blank answer to a required item counts as missing'
);
select throws_ok(
  format('select public.confirm_checklist_record(%L)', (select val ->> 'id' from t where key = 'r2')),
  '42501', null, 'a driver cannot confirm a record'
);

-- A new failure blocks on every vehicle: a passing check on V2 does not help.
insert into t select 'r3', public.submit_checklist(pg_temp.list('shift_start'), 'a1410000-0000-4000-8000-000000000001', pg_temp.answers('shift_start', true));
select lives_ok(
  $$select public.submit_checklist(pg_temp.list('shift_start'), 'a1410000-0000-4000-8000-000000000002', pg_temp.answers('shift_start', false))$$,
  'D1 passes the check on V2'
);
select is(
  (public.start_shift('a1410000-0000-4000-8000-000000000002', null, null, true) ->> 'status'),
  'blocked', 'the failure on V1 still blocks a start on V2'
);

select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);
select is((select count(*)::int from public.checklist_record), 0, 'D2 sees no records of others');

select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select is((select count(*)::int from public.checklist_record), 4, 'the editor sees all records');
select throws_ok(
  format('select public.confirm_checklist_record(%L)',
    public.submit_checklist(pg_temp.list('shift_start'), 'a1410000-0000-4000-8000-000000000004', pg_temp.answers('shift_start', true)) ->> 'id'),
  '42501', null, 'nobody confirms their own failed check'
);
select is(
  (public.confirm_checklist_record((select (val ->> 'id')::uuid from t where key = 'r2')) ->> 'confirmed_by'),
  'b1400000-0000-4000-8000-0000000000e1', 'the editor confirms a record'
);
select throws_ok(
  $$update public.checklist set template = null where id = pg_temp.list('shift_start')$$,
  '42501', null, 'the template (and so the one-year retention) cannot be changed'
);
select throws_ok(
  $$insert into public.checklist (operator_id, name, moment, template) values
    ('a1400000-0000-4000-8000-000000000001', '{"en": "Fake"}', 'shift_end', 'alcohol_check')$$,
  '42501', null, '… nor set by hand'
);
select is((select count(*)::int from public.tracking_device), 2, 'the editor sees the operator''s phones');
reset role;
-- Deleting a vehicle ends its shift and keeps the log.
delete from public.vehicle where id = 'a1410000-0000-4000-8000-000000000001';
select is(
  (select ended_how::text || '/' || vehicle_name from public.shift where id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 's4')),
  'by_hand/V1', 'deleting a vehicle ends its open shift; the log keeps the vehicle name'
);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b1400000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
reset role;

-- -----------------------------------------------------------------------------
-- Retention
-- -----------------------------------------------------------------------------

-- Alcohol records: 364 days kept, 366 days deleted. Other records and
-- shifts: the operator's setting (365 days).
insert into public.checklist (id, operator_id, name, moment) values
  ('a1430000-0000-4000-8000-000000000001', 'a1400000-0000-4000-8000-000000000001', '{"en": "Tyres"}', 'shift_start');
insert into public.checklist_record (id, operator_id, checklist_name, template, moment, vehicle_name, answers, passed, blocking_failed, checked_at) values
  ('a1440000-0000-4000-8000-000000000001', 'a1400000-0000-4000-8000-000000000001', '{"en": "A"}', 'alcohol_check', 'shift_start', 'V1', '[]', true, false, now() - interval '364 days'),
  ('a1440000-0000-4000-8000-000000000002', 'a1400000-0000-4000-8000-000000000001', '{"en": "A"}', 'alcohol_check', 'shift_start', 'V1', '[]', true, false, now() - interval '366 days'),
  ('a1440000-0000-4000-8000-000000000003', 'a1400000-0000-4000-8000-000000000001', '{"en": "T"}', null, 'shift_start', 'V1', '[]', true, false, now() - interval '300 days'),
  ('a1440000-0000-4000-8000-000000000004', 'a1400000-0000-4000-8000-000000000001', '{"en": "T"}', null, 'shift_start', 'V1', '[]', true, false, now() - interval '400 days');
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_at, ended_at, ended_how) values
  ('a1450000-0000-4000-8000-000000000001', 'a1400000-0000-4000-8000-000000000001', 'a1410000-0000-4000-8000-000000000004', 'V4',
   now() - interval '401 days', now() - interval '400 days', 'automatic');
update public.checklist_record set shift_id = 'a1450000-0000-4000-8000-000000000001'
 where id = 'a1440000-0000-4000-8000-000000000001';
update public.operator set shift_log_retention_days = 365 where id = 'a1400000-0000-4000-8000-000000000001';

select private.purge_expired_data();

select is(
  array(select id::text from public.checklist_record where id::text like 'a1440000%' order by id),
  array['a1440000-0000-4000-8000-000000000001', 'a1440000-0000-4000-8000-000000000003'],
  'alcohol checks are kept one year, other records per the operator setting'
);
select is(
  (select count(*)::int from public.shift where id = 'a1450000-0000-4000-8000-000000000001'),
  0, 'shifts older than the setting are deleted'
);
select is(
  (select shift_id from public.checklist_record where id = 'a1440000-0000-4000-8000-000000000001'),
  null, '… the alcohol check of that shift stays'
);
select is(
  (select count(*)::int from public.shift where operator_id = 'a1400000-0000-4000-8000-000000000001'),
  4, 'recent shifts stay'
);

-- Deleting an operator with an open shift (made in this transaction).
insert into public.shift (operator_id, vehicle_id, vehicle_name) values
  ('a1400000-0000-4000-8000-000000000002', 'a1410000-0000-4000-8000-000000000005', 'VO2');
select lives_ok(
  $$delete from public.operator where id = 'a1400000-0000-4000-8000-000000000002'$$,
  'an operator with an open shift can be deleted'
);

select * from finish();
rollback;
