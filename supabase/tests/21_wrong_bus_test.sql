-- Wrong bus (20261207100000_wrong_bus.sql, vehicle-app#43): today's trips per
-- vehicle, the alcohol check across buses, and "Change bus" during a shift.
--
-- Fixture (operator W; its time zone is chosen so that it is about noon
-- there now, so "earlier today" and "later today" are both today)
--   vehicles: B1, B2, B3 (sign-in), B4 (inactive), BT (no sign-in, tracker)
--   staff: owner OW, editor E, driver D ("Sato", drives B1, B2, BT),
--          driver D2 (drives B1, B3); U is staff of another operator
--   trips today: T1 B1 18:00; T2 B2 06:00 (over); T3 usual B2, set to B3
--          today, 19:00; T4 any vehicle 20:00; T5 B4 18:00 (inactive bus);
--          T6 B1 17:00 cancelled; live trip L on B2, running, no times
--   planned shifts of D today: B1 now … +4 h; B2 earlier (over)
--   checklists: the alcohol check (short, all vehicles) and "B2 inspection"
--   (B2 only)
begin;
create extension if not exists pgtap with schema extensions;
select plan(54);

-- About noon in W's time zone (Etc/GMT-N is UTC+N).
create function pg_temp.noon_tz() returns text language sql as $$
  select case when o > 0 then 'Etc/GMT-' || o when o < 0 then 'Etc/GMT+' || -o else 'Etc/GMT' end
    from (select 12 - extract(hour from now() at time zone 'UTC')::integer as o) x
$$;

insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values
  ('b2100000-0000-4000-8000-0000000000a1', 'owner-w@example.test', false, '{}'),
  ('b2100000-0000-4000-8000-0000000000e1', 'editor-w@example.test', false, '{}'),
  ('b2100000-0000-4000-8000-0000000000d1', 'd-w@example.test', false, '{}'),
  ('b2100000-0000-4000-8000-0000000000d2', 'd2-w@example.test', false, '{}'),
  ('b2100000-0000-4000-8000-0000000000f1', 'u-other@example.test', false, '{}');

insert into public.operator (id, slug, name, timezone) values
  ('a2100000-0000-4000-8000-000000000001', 'wrong-bus-test', '{"en": "W"}', pg_temp.noon_tz()),
  ('a2100000-0000-4000-8000-000000000002', 'wrong-bus-other', '{"en": "O"}', 'Asia/Tokyo');
insert into public.staff_role (operator_id, user_id, role) values
  ('a2100000-0000-4000-8000-000000000001', 'b2100000-0000-4000-8000-0000000000a1', 'owner'),
  ('a2100000-0000-4000-8000-000000000001', 'b2100000-0000-4000-8000-0000000000e1', 'editor'),
  ('a2100000-0000-4000-8000-000000000001', 'b2100000-0000-4000-8000-0000000000d1', 'driver'),
  ('a2100000-0000-4000-8000-000000000001', 'b2100000-0000-4000-8000-0000000000d2', 'driver'),
  ('a2100000-0000-4000-8000-000000000002', 'b2100000-0000-4000-8000-0000000000f1', 'owner');
insert into public.staff_profile (user_id, display_name) values
  ('b2100000-0000-4000-8000-0000000000d1', 'Sato'),
  ('b2100000-0000-4000-8000-0000000000d2', 'Ito');
insert into public.vehicle (id, operator_id, name, traccar_device_id, sign_in_required, active) values
  ('a2110000-0000-4000-8000-000000000001', 'a2100000-0000-4000-8000-000000000001', 'B1', null, true, true),
  ('a2110000-0000-4000-8000-000000000002', 'a2100000-0000-4000-8000-000000000001', 'B2', null, true, true),
  ('a2110000-0000-4000-8000-000000000003', 'a2100000-0000-4000-8000-000000000001', 'B3', null, true, true),
  ('a2110000-0000-4000-8000-000000000004', 'a2100000-0000-4000-8000-000000000001', 'B4', null, true, false),
  ('a2110000-0000-4000-8000-000000000005', 'a2100000-0000-4000-8000-000000000001', 'BT', 'TRK-WRONGBUS-00001', false, true);
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('a2100000-0000-4000-8000-000000000001', 'b2100000-0000-4000-8000-0000000000d1', 'a2110000-0000-4000-8000-000000000001'),
  ('a2100000-0000-4000-8000-000000000001', 'b2100000-0000-4000-8000-0000000000d1', 'a2110000-0000-4000-8000-000000000002'),
  ('a2100000-0000-4000-8000-000000000001', 'b2100000-0000-4000-8000-0000000000d1', 'a2110000-0000-4000-8000-000000000005'),
  ('a2100000-0000-4000-8000-000000000001', 'b2100000-0000-4000-8000-0000000000d2', 'a2110000-0000-4000-8000-000000000001'),
  ('a2100000-0000-4000-8000-000000000001', 'b2100000-0000-4000-8000-0000000000d2', 'a2110000-0000-4000-8000-000000000003');

insert into public.route (id, operator_id, name) values
  ('a2120000-0000-4000-8000-000000000001', 'a2100000-0000-4000-8000-000000000001', '{"en": "R"}');
insert into public.stop (id, operator_id, name, location) values
  ('a2130000-0000-4000-8000-000000000001', 'a2100000-0000-4000-8000-000000000001', '{"en": "S1"}', 'SRID=4326;POINT(135.7 35.0)'),
  ('a2130000-0000-4000-8000-000000000002', 'a2100000-0000-4000-8000-000000000001', '{"en": "S2"}', 'SRID=4326;POINT(135.71 35.0)');
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('a2140000-0000-4000-8000-000000000001', 'a2100000-0000-4000-8000-000000000001', 'a2120000-0000-4000-8000-000000000001', 'P');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('a2100000-0000-4000-8000-000000000001', 'a2140000-0000-4000-8000-000000000001', 1, 'a2130000-0000-4000-8000-000000000001', 0, 0),
  ('a2100000-0000-4000-8000-000000000001', 'a2140000-0000-4000-8000-000000000001', 2, 'a2130000-0000-4000-8000-000000000002', 600, 600);
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  ('a2150000-0000-4000-8000-000000000001', 'a2100000-0000-4000-8000-000000000001', 'all days', 127, '2026-01-01', '2030-12-31');
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time, vehicle_id) values
  ('a2160000-0000-4000-8000-000000000001', 'a2100000-0000-4000-8000-000000000001', 'a2140000-0000-4000-8000-000000000001', 'a2150000-0000-4000-8000-000000000001', 18 * 3600, 'a2110000-0000-4000-8000-000000000001'),
  ('a2160000-0000-4000-8000-000000000002', 'a2100000-0000-4000-8000-000000000001', 'a2140000-0000-4000-8000-000000000001', 'a2150000-0000-4000-8000-000000000001', 6 * 3600, 'a2110000-0000-4000-8000-000000000002'),
  ('a2160000-0000-4000-8000-000000000003', 'a2100000-0000-4000-8000-000000000001', 'a2140000-0000-4000-8000-000000000001', 'a2150000-0000-4000-8000-000000000001', 19 * 3600, 'a2110000-0000-4000-8000-000000000002'),
  ('a2160000-0000-4000-8000-000000000004', 'a2100000-0000-4000-8000-000000000001', 'a2140000-0000-4000-8000-000000000001', 'a2150000-0000-4000-8000-000000000001', 20 * 3600, null),
  ('a2160000-0000-4000-8000-000000000005', 'a2100000-0000-4000-8000-000000000001', 'a2140000-0000-4000-8000-000000000001', 'a2150000-0000-4000-8000-000000000001', 18 * 3600, 'a2110000-0000-4000-8000-000000000004'),
  ('a2160000-0000-4000-8000-000000000006', 'a2100000-0000-4000-8000-000000000001', 'a2140000-0000-4000-8000-000000000001', 'a2150000-0000-4000-8000-000000000001', 17 * 3600, 'a2110000-0000-4000-8000-000000000001');

create function pg_temp.today() returns date language sql as $$
  select (now() at time zone (select timezone from public.operator where id = 'a2100000-0000-4000-8000-000000000001'))::date
$$;
grant execute on function pg_temp.today() to authenticated;

insert into public.trip_instance (operator_id, service_date, kind, trip_id, vehicle_id, status) values
  ('a2100000-0000-4000-8000-000000000001', pg_temp.today(), 'scheduled', 'a2160000-0000-4000-8000-000000000001', null, 'planned'),
  ('a2100000-0000-4000-8000-000000000001', pg_temp.today(), 'scheduled', 'a2160000-0000-4000-8000-000000000002', null, 'planned'),
  ('a2100000-0000-4000-8000-000000000001', pg_temp.today(), 'scheduled', 'a2160000-0000-4000-8000-000000000003', 'a2110000-0000-4000-8000-000000000003', 'planned'),
  ('a2100000-0000-4000-8000-000000000001', pg_temp.today(), 'scheduled', 'a2160000-0000-4000-8000-000000000004', null, 'planned'),
  ('a2100000-0000-4000-8000-000000000001', pg_temp.today(), 'scheduled', 'a2160000-0000-4000-8000-000000000005', null, 'planned'),
  ('a2100000-0000-4000-8000-000000000001', pg_temp.today(), 'scheduled', 'a2160000-0000-4000-8000-000000000006', null, 'cancelled'),
  -- Tomorrow does not count.
  ('a2100000-0000-4000-8000-000000000001', pg_temp.today() + 1, 'scheduled', 'a2160000-0000-4000-8000-000000000004', 'a2110000-0000-4000-8000-000000000005', 'planned');
insert into public.trip_instance (operator_id, service_date, kind, vehicle_id, status, started_by, title) values
  ('a2100000-0000-4000-8000-000000000001', pg_temp.today(), 'live', 'a2110000-0000-4000-8000-000000000002', 'active', 'driver', '{"en": "Tour"}');

insert into public.planned_shift (id, operator_id, service_date, user_id, vehicle_id, starts_at, ends_at) values
  ('a2170000-0000-4000-8000-000000000001', 'a2100000-0000-4000-8000-000000000001', pg_temp.today(),
   'b2100000-0000-4000-8000-0000000000d1', 'a2110000-0000-4000-8000-000000000001', now(), now() + interval '4 hours'),
  ('a2170000-0000-4000-8000-000000000002', 'a2100000-0000-4000-8000-000000000001', pg_temp.today(),
   'b2100000-0000-4000-8000-0000000000d1', 'a2110000-0000-4000-8000-000000000002', now() - interval '5 hours', now() - interval '1 hour');

-- Checklists: the alcohol check (short) and an inspection for B2 only.
select set_config('request.jwt.claims', '{"sub": "b2100000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select public.create_alcohol_check_template('a2100000-0000-4000-8000-000000000001', 'short', 8);
select set_config('request.jwt.claims', '', true);
insert into public.checklist (id, operator_id, name, moment) values
  ('a2180000-0000-4000-8000-000000000001', 'a2100000-0000-4000-8000-000000000001', '{"en": "B2 inspection"}', 'shift_start');
insert into public.checklist_vehicle (operator_id, checklist_id, vehicle_id) values
  ('a2100000-0000-4000-8000-000000000001', 'a2180000-0000-4000-8000-000000000001', 'a2110000-0000-4000-8000-000000000002');
insert into public.checklist_item (operator_id, checklist_id, label, kind, expected, blocks_start) values
  ('a2100000-0000-4000-8000-000000000001', 'a2180000-0000-4000-8000-000000000001', '{"en": "Tyres fine"}', 'yes_no', 'true', false);

create temporary table t (key text primary key, val jsonb);
grant all on t to authenticated;

-- The shift-start alcohol check of W.
create function pg_temp.alcohol() returns uuid language sql as $$
  select id from public.checklist
   where operator_id = 'a2100000-0000-4000-8000-000000000001' and template = 'alcohol_check' and moment = 'shift_start'
$$;
-- Answers that pass (p_ok) or fail every yes/no item; other optional items
-- are left out.
create function pg_temp.answers(p_checklist uuid, p_ok boolean default true) returns jsonb language sql as $$
  select jsonb_object_agg(i.id::text, case i.kind
           when 'yes_no' then case when p_ok then coalesce(i.expected, 'true') else to_jsonb(not coalesce((i.expected #>> '{}')::boolean, true)) end
           when 'number' then '0'::jsonb
           when 'choice' then i.options -> 0 -> 'value'
           else '"ok"'::jsonb end)
    from public.checklist_item i
   where i.checklist_id = p_checklist and (i.required or i.kind = 'yes_no')
$$;
grant execute on function pg_temp.alcohol(), pg_temp.answers(uuid, boolean) to authenticated;

set local role authenticated;

-- -----------------------------------------------------------------------------
-- vehicle_trips_today
-- -----------------------------------------------------------------------------

select set_config('request.jwt.claims', '{"sub": "b2100000-0000-4000-8000-0000000000f1", "role": "authenticated"}', true);
select throws_ok(
  $$select public.vehicle_trips_today('a2100000-0000-4000-8000-000000000001')$$,
  '42501', null, 'staff of another operator cannot see the trips'
);

select set_config('request.jwt.claims', '{"sub": "b2100000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
insert into t values ('today', public.vehicle_trips_today('a2100000-0000-4000-8000-000000000001'));

select is((select val ->> 'service_date' from t where key = 'today'), pg_temp.today()::text,
  'the service date is today in the operator''s time zone');
select is(
  (select array_agg(v ->> 'vehicle_name' order by o) from t, jsonb_array_elements(val -> 'vehicles') with ordinality as x (v, o) where key = 'today'),
  array['B1', 'B3', 'B2'],
  'vehicles with trips left, earliest first: the usual vehicle, today''s vehicle, a running live trip (no time) last'
);
select is(
  (select v from t, jsonb_array_elements(val -> 'vehicles') v where key = 'today' and v ->> 'vehicle_name' = 'B1') - 'next_start' - 'vehicle_id',
  '{"vehicle_name": "B1", "trips": 1, "in_shift": false, "can_drive": true}'::jsonb,
  'B1: one trip left (the cancelled one does not count), free, the driver may drive it'
);
select is(
  (select (v ->> 'next_start')::timestamptz from t, jsonb_array_elements(val -> 'vehicles') v where key = 'today' and v ->> 'vehicle_name' = 'B1'),
  (pg_temp.today()::timestamp + interval '18 hours') at time zone pg_temp.noon_tz(),
  'B1''s next trip starts at 18:00 local time'
);
select is(
  (select (v ->> 'trips')::int from t, jsonb_array_elements(val -> 'vehicles') v where key = 'today' and v ->> 'vehicle_name' = 'B2'),
  1, 'B2: only the running live trip (the 06:00 trip is over, the 19:00 trip is on B3 today)'
);
select is(
  (select v -> 'next_start' from t, jsonb_array_elements(val -> 'vehicles') v where key = 'today' and v ->> 'vehicle_name' = 'B2'),
  'null'::jsonb, 'a live trip without times has no start time'
);
select is(
  (select (v ->> 'can_drive')::boolean from t, jsonb_array_elements(val -> 'vehicles') v where key = 'today' and v ->> 'vehicle_name' = 'B3'),
  false, 'the driver does not drive B3'
);
select is((select (val ->> 'unassigned_trips')::int from t where key = 'today'), 1,
  'one trip left that any vehicle may run');
select is((select val -> 'planned_shift' ->> 'vehicle_name' from t where key = 'today'), 'B1',
  'the driver''s planned shift that is not over yet');
select ok(
  not exists (select 1 from t, jsonb_array_elements(val -> 'vehicles') v where key = 'today' and v ->> 'vehicle_name' in ('B4', 'BT')),
  'an inactive bus and a bus without trips today are not listed'
);

-- -----------------------------------------------------------------------------
-- The alcohol check counts on any bus within the hour
-- -----------------------------------------------------------------------------

select is(
  (public.submit_checklist(pg_temp.alcohol(), 'a2110000-0000-4000-8000-000000000001', pg_temp.answers(pg_temp.alcohol())) ->> 'passed')::boolean,
  true, 'D passes the alcohol check on B1'
);
insert into t select 'alc', to_jsonb(id) from public.checklist_record
 where user_id = 'b2100000-0000-4000-8000-0000000000d1' and checklist_id = pg_temp.alcohol();
insert into t values ('s1', public.start_shift('a2110000-0000-4000-8000-000000000001', 'PHONE-WRONGBUS-D1'));
select is((select val ->> 'status' from t where key = 's1'), 'started', 'D starts on B1');
select is(
  (select shift_id from public.checklist_record where id = (select (val #>> '{}')::uuid from t where key = 'alc')),
  (select (val -> 'shift' ->> 'id')::uuid from t where key = 's1'),
  'the alcohol check is linked to the shift'
);
select is((public.end_shift((select (val -> 'shift' ->> 'id')::uuid from t where key = 's1')) ->> 'status'), 'ended',
  'D ends the drive (wrong bus)');

insert into t values ('s2a', public.start_shift('a2110000-0000-4000-8000-000000000002', 'PHONE-WRONGBUS-D1'));
select is(
  (select val from t where key = 's2a'),
  jsonb_build_object('status', 'checklists_required', 'checklists', jsonb_build_array('a2180000-0000-4000-8000-000000000001')),
  'starting again on B2 within the hour asks only B2''s own checklist, not the alcohol check again'
);
select is(
  (public.submit_checklist('a2180000-0000-4000-8000-000000000001', 'a2110000-0000-4000-8000-000000000002',
     pg_temp.answers('a2180000-0000-4000-8000-000000000001')) ->> 'passed')::boolean,
  true, 'D does the B2 inspection'
);
insert into t values ('s2', public.start_shift('a2110000-0000-4000-8000-000000000002', 'PHONE-WRONGBUS-D1'));
select is((select val ->> 'status' from t where key = 's2'), 'started', 'D starts on B2');
select is(
  (select shift_id from public.checklist_record where id = (select (val #>> '{}')::uuid from t where key = 'alc')),
  (select (val -> 'shift' ->> 'id')::uuid from t where key = 's1'),
  'the reused alcohol check stays with the first shift'
);
select is(
  (select count(*)::int from public.checklist_record
    where checklist_id = 'a2180000-0000-4000-8000-000000000001' and shift_id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 's2')),
  1, 'the inspection is linked to the new shift'
);

-- Another driver is on B1.
select set_config('request.jwt.claims', '{"sub": "b2100000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);
select public.submit_checklist(pg_temp.alcohol(), 'a2110000-0000-4000-8000-000000000001', pg_temp.answers(pg_temp.alcohol()));
insert into t values ('s3', public.start_shift('a2110000-0000-4000-8000-000000000001', 'PHONE-WRONGBUS-D2'));
select is((select val ->> 'status' from t where key = 's3'), 'started', 'D2 starts on B1');

-- in_shift: another person's open shift, not the caller's own.
select is(
  (select (v ->> 'in_shift')::boolean from jsonb_array_elements(public.vehicle_trips_today('a2100000-0000-4000-8000-000000000001') -> 'vehicles') v
    where v ->> 'vehicle_name' = 'B1'),
  false, 'D2''s own shift on B1 is not "in a shift" for D2'
);

-- -----------------------------------------------------------------------------
-- change_shift_vehicle
-- -----------------------------------------------------------------------------

select throws_ok(
  format($$select public.change_shift_vehicle(%L, 'a2110000-0000-4000-8000-000000000001')$$,
         (select val -> 'shift' ->> 'id' from t where key = 's2')),
  '42501', null, 'someone not on the shift cannot change its bus'
);

select set_config('request.jwt.claims', '{"sub": "b2100000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select is(
  (select (v ->> 'in_shift')::boolean from jsonb_array_elements(public.vehicle_trips_today('a2100000-0000-4000-8000-000000000001') -> 'vehicles') v
    where v ->> 'vehicle_name' = 'B1'),
  true, 'for D, B1 is in another person''s shift'
);
select throws_ok(
  format($$select public.change_shift_vehicle(%L, 'a2110000-0000-4000-8000-000000000003')$$,
         (select val -> 'shift' ->> 'id' from t where key = 's2')),
  '42501', null, 'a driver cannot change to a bus they do not drive'
);
select is(
  public.change_shift_vehicle((select (val -> 'shift' ->> 'id')::uuid from t where key = 's2'), 'a2110000-0000-4000-8000-000000000002') ->> 'status',
  'unchanged', 'the same bus again changes nothing'
);
insert into t values ('c1', public.change_shift_vehicle((select (val -> 'shift' ->> 'id')::uuid from t where key = 's2'), 'a2110000-0000-4000-8000-000000000001'));
select is(
  (select val - 'open_shift' - 'open_shifts' from t where key = 'c1'),
  '{"status": "conflict", "reason": "vehicle_in_shift"}'::jsonb,
  'B1 is in D2''s shift: ask first'
);
select is((select val -> 'open_shift' ->> 'driver_name' from t where key = 'c1'), 'Ito', '… naming its driver');

insert into t values ('c2', public.change_shift_vehicle((select (val -> 'shift' ->> 'id')::uuid from t where key = 's2'), 'a2110000-0000-4000-8000-000000000001', null, true));
select is((select val ->> 'status' from t where key = 'c2'), 'changed', 'with takeover, the shift changes to B1');
select is(
  (select val -> 'shift' ->> 'id' from t where key = 'c2'), (select val -> 'shift' ->> 'id' from t where key = 's2'),
  'it is the same shift (the drive goes on)'
);
select is(
  (select jsonb_build_object('vehicle', val -> 'shift' ->> 'vehicle_name', 'device', val -> 'shift' ->> 'tracking_device_id') from t where key = 'c2'),
  '{"vehicle": "B1", "device": "PHONE-WRONGBUS-D1"}'::jsonb,
  'the shift is on B1 now, with the same phone'
);
select is(
  (select ended_how::text from public.shift where id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 's3')),
  null, 'D cannot see D2''s shift (RLS) …'
);
reset role;
select is(
  (select ended_how::text from public.shift where id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 's3')),
  'takeover', '… which ended by takeover'
);
select is(
  (select jsonb_build_object('from', from_vehicle_name, 'to', to_vehicle_name, 'by', changed_by, 'takeover', takeover_of)
     from public.shift_vehicle_change where id = (select (val ->> 'change_id')::uuid from t where key = 'c2')),
  jsonb_build_object('from', 'B2', 'to', 'B1', 'by', 'b2100000-0000-4000-8000-0000000000d1',
                     'takeover', (select val -> 'shift' ->> 'id' from t where key = 's3')),
  'the change is logged for Office'
);
select is(
  (select tracking from public.shift_crew where shift_id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 's2')
      and user_id = 'b2100000-0000-4000-8000-0000000000d1'),
  true, 'the driver''s phone still tracks'
);
set local role authenticated;

insert into t values ('c3', public.change_shift_vehicle((select (val -> 'shift' ->> 'id')::uuid from t where key = 's2'), 'a2110000-0000-4000-8000-000000000005'));
select is(
  (select jsonb_build_object('status', val ->> 'status', 'device', val -> 'shift' -> 'tracking_device_id', 'tracking', val -> 'shift' -> 'tracking') from t where key = 'c3'),
  '{"status": "changed", "device": null, "tracking": false}'::jsonb,
  'to a bus with its own tracker: the phone stops tracking'
);
insert into t values ('c4', public.change_shift_vehicle((select (val -> 'shift' ->> 'id')::uuid from t where key = 's2'), 'a2110000-0000-4000-8000-000000000002', 'PHONE-WRONGBUS-D1'));
select is(
  (select jsonb_build_object('status', val ->> 'status', 'device', val -> 'shift' ->> 'tracking_device_id') from t where key = 'c4'),
  '{"status": "changed", "device": "PHONE-WRONGBUS-D1"}'::jsonb,
  'back to B2 with the phone: B2''s inspection was already done in this shift'
);
select is(
  (select count(*)::int from public.shift_vehicle_change where shift_id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 's2')),
  3, 'the crew sees the shift''s changes'
);
select throws_ok(
  $$insert into public.shift_vehicle_change (operator_id, shift_id, from_vehicle_name, to_vehicle_name)
    values ('a2100000-0000-4000-8000-000000000001', (select (val -> 'shift' ->> 'id')::uuid from t where key = 's2'), 'x', 'y')$$,
  '42501', null, 'nobody writes the log directly'
);

select set_config('request.jwt.claims', '{"sub": "b2100000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);
select is(
  (select count(*)::int from public.shift_vehicle_change), 0,
  'another driver does not see it'
);
select set_config('request.jwt.claims', '{"sub": "b2100000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select is(
  (select count(*)::int from public.shift_vehicle_change where operator_id = 'a2100000-0000-4000-8000-000000000001'), 3,
  'editors see every change'
);
select throws_ok(
  format($$select public.change_shift_vehicle(%L, 'a2110000-0000-4000-8000-000000000004')$$,
         (select val -> 'shift' ->> 'id' from t where key = 's2')),
  'P0001', 'vehicle is not active', 'not to an inactive bus'
);
select set_config('request.jwt.claims', '{"sub": "b2100000-0000-4000-8000-0000000000f1", "role": "authenticated"}', true);
select throws_ok(
  format($$select public.change_shift_vehicle(%L, 'a2110000-0000-4000-8000-000000000001')$$,
         (select val -> 'shift' ->> 'id' from t where key = 's2')),
  '42501', null, 'staff of another operator cannot change it'
);

-- An alcohol check that let the shift start stays valid during the drive,
-- also hours later (it is the same drive) …
reset role;
update public.shift set started_at = now() - interval '3 hours'
 where id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 's2');
update public.checklist_record set checked_at = now() - interval '3 hours 10 minutes'
 where id = (select (val #>> '{}')::uuid from t where key = 'alc');
-- The inspection now applies to B1 too: per vehicle, the run on B2 does not
-- count for B1.
insert into public.checklist_vehicle (operator_id, checklist_id, vehicle_id) values
  ('a2100000-0000-4000-8000-000000000001', 'a2180000-0000-4000-8000-000000000001', 'a2110000-0000-4000-8000-000000000001');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b2100000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select is(
  public.change_shift_vehicle((select (val -> 'shift' ->> 'id')::uuid from t where key = 's2'), 'a2110000-0000-4000-8000-000000000001'),
  jsonb_build_object('status', 'checklists_required', 'checklists', jsonb_build_array('a2180000-0000-4000-8000-000000000001')),
  'hours into the drive, changing to B1 asks B1''s inspection (per bus) but not the alcohol check'
);
select public.submit_checklist('a2180000-0000-4000-8000-000000000001', 'a2110000-0000-4000-8000-000000000001',
  pg_temp.answers('a2180000-0000-4000-8000-000000000001'));

-- An editor changes the bus for the driver: the driver's checks count, not
-- the editor's (whose own failed check does not hold it).
reset role;
insert into public.checklist_record (operator_id, checklist_id, checklist_name, template, moment, vehicle_id, vehicle_name,
                                     user_id, answers, passed, blocking_failed)
values ('a2100000-0000-4000-8000-000000000001', pg_temp.alcohol(), '{"en": "Alcohol"}', 'alcohol_check', 'shift_start',
        'a2110000-0000-4000-8000-000000000001', 'B1', 'b2100000-0000-4000-8000-0000000000e1', '[]', false, true);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b2100000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select is(
  public.change_shift_vehicle((select (val -> 'shift' ->> 'id')::uuid from t where key = 's2'), 'a2110000-0000-4000-8000-000000000001') ->> 'status',
  'changed', 'an editor moves the drive to B1 with the driver''s inspection'
);
select is(
  (select count(*)::int from public.checklist_record
    where checklist_id = 'a2180000-0000-4000-8000-000000000001' and vehicle_id = 'a2110000-0000-4000-8000-000000000001'
      and shift_id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 's2')),
  1, 'the driver''s B1 inspection is linked to the shift'
);
select set_config('request.jwt.claims', '{"sub": "b2100000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);

-- … but a new drive after more than an hour asks it again.
select is((public.end_shift((select (val -> 'shift' ->> 'id')::uuid from t where key = 's2')) ->> 'status'), 'ended', 'D ends the drive');
select is(
  public.start_shift('a2110000-0000-4000-8000-000000000001', 'PHONE-WRONGBUS-D1'),
  jsonb_build_object('status', 'checklists_required', 'checklists', jsonb_build_array(pg_temp.alcohol(), 'a2180000-0000-4000-8000-000000000001')),
  'a new drive more than an hour after the alcohol check asks it again (and B1''s inspection, which went with the last drive)'
);

select set_config('request.jwt.claims', '{"sub": "b2100000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select throws_ok(
  format($$select public.change_shift_vehicle(%L, 'a2110000-0000-4000-8000-000000000002')$$,
         (select val -> 'shift' ->> 'id' from t where key = 's2')),
  'P0001', 'the shift has ended', 'an ended shift cannot change its bus'
);

-- A failed alcohol check holds a change as it holds a start.
select set_config('request.jwt.claims', '{"sub": "b2100000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select public.submit_checklist(pg_temp.alcohol(), 'a2110000-0000-4000-8000-000000000001', pg_temp.answers(pg_temp.alcohol()));
select public.submit_checklist('a2180000-0000-4000-8000-000000000001', 'a2110000-0000-4000-8000-000000000001',
  pg_temp.answers('a2180000-0000-4000-8000-000000000001'));
insert into t values ('s4', public.start_shift('a2110000-0000-4000-8000-000000000001', 'PHONE-WRONGBUS-D1'));
select is((select val ->> 'status' from t where key = 's4'), 'started', 'D starts again after new checks');
select is(
  (public.submit_checklist(pg_temp.alcohol(), 'a2110000-0000-4000-8000-000000000002', pg_temp.answers(pg_temp.alcohol(), false)) ->> 'blocking_failed')::boolean,
  true, 'a failed alcohol check'
);
select is(
  public.change_shift_vehicle((select (val -> 'shift' ->> 'id')::uuid from t where key = 's4'), 'a2110000-0000-4000-8000-000000000002') ->> 'status',
  'blocked', 'holds the change to another bus'
);

-- Once the office has confirmed the failure, the earlier pass does not
-- count any more: a new drive needs a new check.
reset role;
update public.checklist_record set confirmed_at = now(), confirmed_by = 'b2100000-0000-4000-8000-0000000000e1'
 where user_id = 'b2100000-0000-4000-8000-0000000000d1' and blocking_failed;
set local role authenticated;
select is((public.end_shift((select (val -> 'shift' ->> 'id')::uuid from t where key = 's4')) ->> 'status'), 'ended', 'D ends that drive');
select is(
  public.start_shift('a2110000-0000-4000-8000-000000000001', 'PHONE-WRONGBUS-D1') -> 'checklists',
  jsonb_build_array(pg_temp.alcohol(), 'a2180000-0000-4000-8000-000000000001'),
  'after a confirmed failure, the earlier passing alcohol check does not count'
);

select * from finish();
rollback;
