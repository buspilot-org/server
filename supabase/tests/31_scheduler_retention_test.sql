-- Scheduler and retention of trip instances (server#93):
-- 20261216130000_scheduler_retention.sql. Uses the demo operator from
-- seed.sql (trips 801 and 802 on school days, Mon–Fri, holidays skipped).
-- 2026-12-01 (Tue), 2026-12-02 (Wed) and 2026-12-03 (Thu) are school days.
begin;
create extension if not exists pgtap with schema extensions;
select plan(14);

-- An imported operator with one route, pattern, trip and calendar.
insert into public.operator (id, slug, name, source, default_visibility) values
  ('a9000000-0000-4000-8000-000000000001', 'gtfs-sched-test', '{"ja": "取込"}', 'import', 'public');
insert into public.stop (id, operator_id, gtfs_id, name, location) values
  ('a9000000-0000-4000-8000-000000000201', 'a9000000-0000-4000-8000-000000000001', 'S1', '{"ja": "一"}', 'SRID=4326;POINT(135.2 34.7)'),
  ('a9000000-0000-4000-8000-000000000202', 'a9000000-0000-4000-8000-000000000001', 'S2', '{"ja": "二"}', 'SRID=4326;POINT(135.21 34.71)');
insert into public.route (id, operator_id, gtfs_id, name) values
  ('a9000000-0000-4000-8000-000000000101', 'a9000000-0000-4000-8000-000000000001', 'R1', '{"ja": "線"}');
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('a9000000-0000-4000-8000-000000000301', 'a9000000-0000-4000-8000-000000000001', 'a9000000-0000-4000-8000-000000000101', 'p');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('a9000000-0000-4000-8000-000000000001', 'a9000000-0000-4000-8000-000000000301', 1, 'a9000000-0000-4000-8000-000000000201', 0, 0),
  ('a9000000-0000-4000-8000-000000000001', 'a9000000-0000-4000-8000-000000000301', 2, 'a9000000-0000-4000-8000-000000000202', 300, 300);
insert into public.service_calendar (id, operator_id, gtfs_id, name, weekdays, start_date, end_date, skip_national_holidays) values
  ('a9000000-0000-4000-8000-000000000501', 'a9000000-0000-4000-8000-000000000001', '毎日', '毎日', 127, '2026-04-01', '2027-03-31', false);
insert into public.trip (id, operator_id, gtfs_id, pattern_id, service_calendar_id, start_time) values
  ('a9000000-0000-4000-8000-000000000801', 'a9000000-0000-4000-8000-000000000001', 'T1',
   'a9000000-0000-4000-8000-000000000301', 'a9000000-0000-4000-8000-000000000501', 8 * 3600);

-- (a) The scheduler: office operators as before, imported ones not.
select ok(private.create_trip_instances('2026-11-30', '2026-12-03') > 0, 'the scheduler still creates instances');
select is((select count(*)::int from public.trip_instance where operator_id = 'd0000000-0000-4000-8000-000000000001'
             and service_date between '2026-11-30' and '2026-12-03'), 8,
  'office operator: two trips on four school days');
select is((select count(*)::int from public.trip_instance where operator_id = 'a9000000-0000-4000-8000-000000000001'), 0,
  'imported operator: no planned instances');
select is((select count(*)::int from public.stop_event where operator_id = 'a9000000-0000-4000-8000-000000000001'), 0,
  'and no stop events');

-- (b) Retention. Only this operator's rows are counted (the purge is global).
-- On 2026-12-04 (JST) instances up to 2026-12-01 can no longer run.
update public.trip_instance set status = 'completed', started_at = '2026-11-30 07:31+09', ended_at = '2026-11-30 08:00+09'
 where trip_id = 'd0000000-0000-4000-8000-000000000801' and service_date = '2026-11-30';
update public.trip_instance set status = 'cancelled'
 where trip_id = 'd0000000-0000-4000-8000-000000000802' and service_date = '2026-11-30';
-- A planned instance in a shift plan, and one with an alert delivery.
insert into public.planned_shift (id, operator_id, service_date, starts_at, ends_at) values
  ('a9000000-0000-4000-8000-0000000000a1', 'd0000000-0000-4000-8000-000000000001', '2026-12-01', '2026-12-01 07:00+09', '2026-12-01 10:00+09');
insert into public.planned_shift_trip (operator_id, planned_shift_id, trip_instance_id)
select operator_id, 'a9000000-0000-4000-8000-0000000000a1', id from public.trip_instance
 where trip_id = 'd0000000-0000-4000-8000-000000000801' and service_date = '2026-12-01';
insert into auth.users (id, is_anonymous) values ('a9000000-0000-4000-8000-0000000000d1', true);
insert into public.device (id) values ('a9000000-0000-4000-8000-0000000000d1');
insert into public.subscription (id, operator_id, device_id, scope, stop_id) values
  ('a9000000-0000-4000-8000-0000000000e1', 'd0000000-0000-4000-8000-000000000001', 'a9000000-0000-4000-8000-0000000000d1', 'stop', 'd0000000-0000-4000-8000-000000000201');
insert into public.alert_delivery (operator_id, subscription_id, trip_instance_id, stop_sequence, kind)
select operator_id, 'a9000000-0000-4000-8000-0000000000e1', id, 1, 'approaching' from public.trip_instance
 where trip_id = 'd0000000-0000-4000-8000-000000000802' and service_date = '2026-12-01';

create temp table ids_1202 as
select id from public.trip_instance where operator_id = 'd0000000-0000-4000-8000-000000000001' and service_date = '2026-12-02';
-- Planned trips have no stop events of their own (server#246); one with ETAs has.
insert into public.stop_event (operator_id, trip_instance_id, stop_sequence, eta)
select 'd0000000-0000-4000-8000-000000000001', id, 1, now() from ids_1202;
select ok((select count(*) from public.stop_event where trip_instance_id in (select id from ids_1202)) > 0, 'stop events exist before');

select lives_ok($$select private.purge_unstarted_trip_instances('2026-12-04 03:27+09')$$, 'purge on 12-04');
select is((select count(*)::int from public.trip_instance where operator_id = 'd0000000-0000-4000-8000-000000000001'
             and service_date = '2026-12-01'), 2, '12-01 is kept by a shift plan and an alert delivery');

-- On 12-05, 12-02 is three days back: its planned instances go, 12-03 stays
-- (a night trip of 12-03 may still start on 12-04/05).
select lives_ok($$select private.purge_unstarted_trip_instances('2026-12-05 03:27+09')$$, 'purge on 12-05');
select is((select count(*)::int from public.trip_instance where id in (select id from ids_1202)), 0, '12-02 gone');
select is((select count(*)::int from public.stop_event where trip_instance_id in (select id from ids_1202)), 0, 'with their stop events');
select is((select count(*)::int from public.trip_instance where operator_id = 'd0000000-0000-4000-8000-000000000001'
             and service_date = '2026-12-03'), 2, '12-03 stays');
select is((select array_agg(status::text order by status::text) from public.trip_instance
            where operator_id = 'd0000000-0000-4000-8000-000000000001' and service_date = '2026-11-30'),
  array['cancelled', 'completed'], 'completed and cancelled instances stay');
select is((select count(*)::int from public.trip_instance where operator_id = 'd0000000-0000-4000-8000-000000000001'
             and service_date = '2026-12-01'), 2, 'still kept on 12-05');

select is((select count(*)::int from cron.job where jobname = 'buspilot-purge-unstarted-trips'), 1, 'runs daily');

select * from finish();
rollback;
