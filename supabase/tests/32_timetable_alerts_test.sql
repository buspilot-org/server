-- Timetable-based alerts (server#94): 20261218100000_timetable_alerts.sql.
-- alert_delivery keyed by trip and service date as well as by trip instance,
-- so a pass is alerted once from the timetable or live, not both.
begin;
create extension if not exists pgtap with schema extensions;
select plan(12);

-- An imported operator with one trip, and a rider following its stop.
insert into public.operator (id, slug, name, source, default_visibility) values
  ('a9400000-0000-4000-8000-000000000001', 'gtfs-tt-alerts-test', '{"ja": "取込"}', 'import', 'public');
insert into public.stop (id, operator_id, gtfs_id, name, location) values
  ('a9400000-0000-4000-8000-000000000201', 'a9400000-0000-4000-8000-000000000001', 'S1', '{"ja": "一"}', 'SRID=4326;POINT(135.2 34.7)'),
  ('a9400000-0000-4000-8000-000000000202', 'a9400000-0000-4000-8000-000000000001', 'S2', '{"ja": "二"}', 'SRID=4326;POINT(135.21 34.71)');
insert into public.route (id, operator_id, gtfs_id, name) values
  ('a9400000-0000-4000-8000-000000000101', 'a9400000-0000-4000-8000-000000000001', 'R1', '{"ja": "線"}');
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('a9400000-0000-4000-8000-000000000301', 'a9400000-0000-4000-8000-000000000001', 'a9400000-0000-4000-8000-000000000101', 'p');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('a9400000-0000-4000-8000-000000000001', 'a9400000-0000-4000-8000-000000000301', 1, 'a9400000-0000-4000-8000-000000000201', 0, 0),
  ('a9400000-0000-4000-8000-000000000001', 'a9400000-0000-4000-8000-000000000301', 2, 'a9400000-0000-4000-8000-000000000202', 300, 300);
insert into public.service_calendar (id, operator_id, gtfs_id, name, weekdays, start_date, end_date, skip_national_holidays) values
  ('a9400000-0000-4000-8000-000000000501', 'a9400000-0000-4000-8000-000000000001', '毎日', '毎日', 127, '2026-04-01', '2027-03-31', false);
insert into public.trip (id, operator_id, gtfs_id, pattern_id, service_calendar_id, start_time) values
  ('a9400000-0000-4000-8000-000000000801', 'a9400000-0000-4000-8000-000000000001', 'T1',
   'a9400000-0000-4000-8000-000000000301', 'a9400000-0000-4000-8000-000000000501', 8 * 3600);
insert into auth.users (id, is_anonymous) values ('a9400000-0000-4000-8000-0000000000d1', true);
insert into public.device (id) values ('a9400000-0000-4000-8000-0000000000d1');
insert into public.subscription (id, operator_id, device_id, scope, stop_id) values
  ('a9400000-0000-4000-8000-0000000000e1', 'a9400000-0000-4000-8000-000000000001', 'a9400000-0000-4000-8000-0000000000d1', 'stop',
   'a9400000-0000-4000-8000-000000000202');

-- (a) From the timetable: no trip instance, keyed by trip and service date.
select lives_ok($$
  insert into public.alert_delivery (operator_id, subscription_id, trip_id, service_date, stop_sequence, kind)
  values ('a9400000-0000-4000-8000-000000000001', 'a9400000-0000-4000-8000-0000000000e1',
          'a9400000-0000-4000-8000-000000000801', '2026-12-03', 2, 'approaching') $$,
  'a timetable alert needs no trip instance');
select throws_ok($$
  insert into public.alert_delivery (operator_id, subscription_id, trip_id, service_date, stop_sequence, kind)
  values ('a9400000-0000-4000-8000-000000000001', 'a9400000-0000-4000-8000-0000000000e1',
          'a9400000-0000-4000-8000-000000000801', '2026-12-03', 2, 'approaching') $$,
  '23505', null, 'the same pass is alerted once');
select lives_ok($$
  insert into public.alert_delivery (operator_id, subscription_id, trip_id, service_date, stop_sequence, kind)
  values ('a9400000-0000-4000-8000-000000000001', 'a9400000-0000-4000-8000-0000000000e1',
          'a9400000-0000-4000-8000-000000000801', '2026-12-04', 2, 'approaching') $$,
  'the next day is another pass');
select throws_ok($$
  insert into public.alert_delivery (operator_id, subscription_id, trip_id, stop_sequence, kind)
  values ('a9400000-0000-4000-8000-000000000001', 'a9400000-0000-4000-8000-0000000000e1',
          'a9400000-0000-4000-8000-000000000801', 2, 'approaching') $$,
  '23514', null, 'a timetable alert needs its service date');
select throws_ok($$
  insert into public.alert_delivery (operator_id, subscription_id, trip_id, service_date, stop_sequence, kind)
  values ('a9400000-0000-4000-8000-000000000001', 'a9400000-0000-4000-8000-0000000000e1',
          'a9400000-0000-4000-8000-000000000899', '2026-12-03', 2, 'approaching') $$,
  '23503', null, 'and a trip of the operator');

-- (b) Live takes over (a trip instance on 12-03, as GTFS-RT would make):
-- its alerts get trip and service date, so the pass alerted from the
-- timetable is not alerted again; others are.
insert into public.trip_instance (id, operator_id, service_date, kind, trip_id) values
  ('a9400000-0000-4000-8000-000000000a03', 'a9400000-0000-4000-8000-000000000001', '2026-12-03', 'scheduled', 'a9400000-0000-4000-8000-000000000801'),
  ('a9400000-0000-4000-8000-000000000a05', 'a9400000-0000-4000-8000-000000000001', '2026-12-05', 'scheduled', 'a9400000-0000-4000-8000-000000000801');
select throws_ok($$
  insert into public.alert_delivery (operator_id, subscription_id, trip_instance_id, stop_sequence, kind)
  values ('a9400000-0000-4000-8000-000000000001', 'a9400000-0000-4000-8000-0000000000e1',
          'a9400000-0000-4000-8000-000000000a03', 2, 'approaching') $$,
  '23505', null, 'live alerts do not repeat a pass alerted from the timetable');
select lives_ok($$
  insert into public.alert_delivery (operator_id, subscription_id, trip_instance_id, stop_sequence, kind)
  values ('a9400000-0000-4000-8000-000000000001', 'a9400000-0000-4000-8000-0000000000e1',
          'a9400000-0000-4000-8000-000000000a03', 2, 'passed') $$,
  'other kinds of the same pass still go out');
insert into public.alert_delivery (operator_id, subscription_id, trip_instance_id, stop_sequence, kind) values
  ('a9400000-0000-4000-8000-000000000001', 'a9400000-0000-4000-8000-0000000000e1', 'a9400000-0000-4000-8000-000000000a05', 2, 'approaching');
select is((select array[trip_id::text, service_date::text] from public.alert_delivery
            where trip_instance_id = 'a9400000-0000-4000-8000-000000000a05'),
  array['a9400000-0000-4000-8000-000000000801', '2026-12-05'], 'a live alert gets its trip and service date');
select throws_ok($$
  insert into public.alert_delivery (operator_id, subscription_id, trip_id, service_date, stop_sequence, kind)
  values ('a9400000-0000-4000-8000-000000000001', 'a9400000-0000-4000-8000-0000000000e1',
          'a9400000-0000-4000-8000-000000000801', '2026-12-05', 2, 'approaching') $$,
  '23505', null, 'and the timetable does not repeat a pass alerted live');

-- (c) The migration's backfill: a row written before it (no trip or service
-- date; the trigger is off to write one) gets them from its trip instance.
alter table public.alert_delivery disable trigger alert_delivery_set_trip;
insert into public.alert_delivery (id, operator_id, subscription_id, trip_instance_id, stop_sequence, kind) values
  ('a9400000-0000-4000-8000-0000000000f1', 'a9400000-0000-4000-8000-000000000001', 'a9400000-0000-4000-8000-0000000000e1',
   'a9400000-0000-4000-8000-000000000a03', 1, 'approaching');
alter table public.alert_delivery enable trigger alert_delivery_set_trip;
update public.alert_delivery ad
   set trip_id = ti.trip_id, service_date = ti.service_date
  from public.trip_instance ti
 where ti.id = ad.trip_instance_id;
select is((select array[trip_id::text, service_date::text] from public.alert_delivery where id = 'a9400000-0000-4000-8000-0000000000f1'),
  array['a9400000-0000-4000-8000-000000000801', '2026-12-03'], 'the backfill sets trip and service date');

-- (d) Office alerts as before: the seed's trip instances alert per instance.
select ok((select count(*) from public.alert_delivery where trip_id is null and trip_instance_id is not null
            and service_date is null) = 0, 'every existing live alert has its service date');

-- (e) A trip the new file no longer has: its alerts go with it.
delete from public.trip where id = 'a9400000-0000-4000-8000-000000000801';
select is((select count(*)::int from public.alert_delivery where subscription_id = 'a9400000-0000-4000-8000-0000000000e1'), 0,
  'deleting a trip deletes its alerts');

select * from finish();
rollback;
