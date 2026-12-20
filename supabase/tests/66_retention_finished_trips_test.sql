-- Retention of finished trips (server#246): stop events come when a trip
-- starts, go 30 days after it ended; trip tracks have their own retention.
-- Uses the demo operator from seed.sql (trips 801 and 802 of the morning loop).
begin;
create extension if not exists pgtap with schema extensions;
select plan(25);

delete from public.trip_instance;
select is(private.create_trip_instances('2027-03-01', '2027-03-01'), 2, 'two planned instances');
create temp table ti as
select (select id from public.trip_instance where trip_id = 'd0000000-0000-4000-8000-000000000801') as a,
       (select id from public.trip_instance where trip_id = 'd0000000-0000-4000-8000-000000000802') as b;
select is_empty($$ select 1 from public.stop_event $$, 'planned instances have no stop events');

-- Start: one upcoming row per pattern stop; rows written in the same
-- transaction (the engine's first progress) stay.
insert into public.stop_event (operator_id, trip_instance_id, stop_sequence, state, arrived_at)
values ('d0000000-0000-4000-8000-000000000001', (select a from ti), 1, 'arrived', now());
update public.trip_instance set status = 'active', started_at = now() where id = (select a from ti);
select results_eq(
  $$ select count(*), count(*) filter (where state = 'upcoming'), count(*) filter (where state = 'arrived')
       from public.stop_event where trip_instance_id = (select a from ti) $$,
  $$ values (6::bigint, 5::bigint, 1::bigint) $$,
  'a started trip gets a row per pattern stop; the arrival written first stays'
);
update public.trip_instance set started_at = now() where id = (select a from ti);
select is((select count(*)::int from public.stop_event where trip_instance_id = (select a from ti)), 6,
  'another update of the running trip adds nothing');

-- An ETA for a planned trip, as the engine writes it (an upsert).
insert into public.stop_event as se (operator_id, trip_instance_id, stop_sequence, eta)
select ti2.operator_id, ti2.id, v.s, now() + interval '5 minutes'
  from public.trip_instance ti2 cross join unnest(array[2, 3]) as v(s)
 where ti2.id = (select b from ti)
on conflict (trip_instance_id, stop_sequence) do update set eta = excluded.eta
 where se.state in ('upcoming', 'approaching');
select is((select count(*)::int from public.stop_event where trip_instance_id = (select b from ti) and eta is not null), 2,
  'ETAs of a planned trip create its rows');

-- Pattern sync: a planned trip with rows (here ETAs) is reset to none.
select private.sync_pattern_stop_events('d0000000-0000-4000-8000-000000000301');
select is_empty($$ select 1 from public.stop_event where trip_instance_id = (select b from ti) $$,
  'the pattern sync resets a planned trip''s rows');
select is((select count(*)::int from public.stop_event where trip_instance_id = (select a from ti)), 6,
  'and keeps the running trip''s');

-- Purge: 30 days after the end, for completed and cancelled trips only.
update public.trip_instance set status = 'completed', ended_at = '2027-03-01 09:00+09' where id = (select a from ti);
update public.trip_instance set status = 'cancelled' where id = (select b from ti);
insert into public.stop_event (operator_id, trip_instance_id, stop_sequence)
values ('d0000000-0000-4000-8000-000000000001', (select b from ti), 1);
select is(private.purge_finished_stop_events('2027-03-30 09:00+09'), 0, 'nothing before 30 days');
select is(private.purge_finished_stop_events('2027-03-31 09:01+09'), 6, 'the completed trip''s rows after 30 days from its end');
select is((select count(*)::int from public.stop_event where trip_instance_id = (select b from ti)), 1,
  'a cancelled trip with no end counts from the day after its service date (not yet)');
select is(private.purge_finished_stop_events('2027-04-01 09:01+09'), 1, '… and then goes');
select is((select count(*)::int from public.trip_instance where id in ((select a from ti), (select b from ti))), 2,
  'the trip instances stay');

-- Planned and active trips keep their rows, however old.
insert into public.trip_instance (id, operator_id, service_date, kind, trip_id, status)
values ('e2460000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', '2027-01-01', 'scheduled',
        'd0000000-0000-4000-8000-000000000801', 'planned');
insert into public.stop_event (operator_id, trip_instance_id, stop_sequence, eta)
values ('d0000000-0000-4000-8000-000000000001', 'e2460000-0000-4000-8000-000000000001', 1, now());
select is(private.purge_finished_stop_events('2027-06-01 09:00+09'), 0, 'a planned trip''s rows stay');

-- Trip track retention: its own column, 30-1830, default 180.
select is((select trip_track_retention_days from public.operator where id = 'd0000000-0000-4000-8000-000000000001'), 180,
  'existing operators keep trip tracks 180 days');
select throws_ok(
  $$ update public.operator set trip_track_retention_days = 29 where id = 'd0000000-0000-4000-8000-000000000001' $$,
  '23514', null, 'at least 30 days'
);
select throws_ok(
  $$ update public.operator set trip_track_retention_days = 1831 where id = 'd0000000-0000-4000-8000-000000000001' $$,
  '23514', null, 'at most 1830 days'
);
select ok(has_column_privilege('authenticated', 'public.operator', 'trip_track_retention_days', 'update'),
  'owners can change it (row access by the operator policies)');

-- Changing it is not a catalog change for riders.
create temp table cv as
select coalesce((select places from public.catalog_version where operator_id = 'd0000000-0000-4000-8000-000000000001'), 0) as places;
update public.operator set trip_track_retention_days = 365 where id = 'd0000000-0000-4000-8000-000000000001';
select is(coalesce((select places from public.catalog_version where operator_id = 'd0000000-0000-4000-8000-000000000001'), 0),
  (select places from cv), 'no new places catalog version for the track retention');
update public.operator set name = name || '{"en": "Demo X"}' where id = 'd0000000-0000-4000-8000-000000000001';
select ok(coalesce((select places from public.catalog_version where operator_id = 'd0000000-0000-4000-8000-000000000001'), 0)
  > (select places from cv), '… a name change still makes one');

-- The daily job, its grants, and pg_cron's run log.
select is((select schedule from cron.job where jobname = 'buspilot-purge-finished-stop-events'), '47 18 * * *',
  'scheduled daily at 03:47 JST');
select ok(not has_function_privilege('authenticated', 'private.purge_finished_stop_events(timestamptz)', 'execute'),
  'not for signed-in users');
select ok(not has_function_privilege('anon', 'private.purge_finished_stop_events(timestamptz)', 'execute'),
  'nor for anon');
select ok(not has_function_privilege('authenticated', 'private.trip_instance_started_stop_events()', 'execute'),
  'the start trigger function neither');
insert into cron.job_run_details (jobid, runid, status, start_time, end_time) values
  (0, -2461, 'succeeded', '2027-05-01 00:00+00', '2027-05-01 00:00:01+00'),
  (0, -2462, 'succeeded', '2027-05-20 00:00+00', '2027-05-20 00:00:01+00');
select private.purge_finished_stop_events('2027-06-01 00:00+00');
select is((select array_agg(runid) from cron.job_run_details where runid in (-2461, -2462)), array[-2462::bigint],
  'run details older than 14 days go');

-- A started live trip without a pattern gets no rows from the pattern.
insert into public.trip_instance (id, operator_id, service_date, kind, route_id, title, status)
select 'e2460000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000001', '2027-06-01', 'live',
       'd0000000-0000-4000-8000-000000000101', '{"en": "Live"}', 'planned';
update public.trip_instance set status = 'active' where id = 'e2460000-0000-4000-8000-000000000002';
select is_empty($$ select 1 from public.stop_event where trip_instance_id = 'e2460000-0000-4000-8000-000000000002' $$,
  'a live trip without a pattern gets no rows from the start trigger');

select * from finish();
rollback;
