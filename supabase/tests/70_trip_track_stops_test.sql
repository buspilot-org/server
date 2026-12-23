-- A trip track built again after its pattern was edited keeps the stop of each
-- sequence (20270210100000_trip_track_stops.sql, server#359).
-- Uses the demo operator from seed.sql (trip 801 of the morning loop, pattern
-- 301, six stops).
begin;
create extension if not exists pgtap with schema extensions;
select plan(8);

delete from public.trip_instance;
select ok(private.create_trip_instances('2027-03-01', '2027-03-01') >= 2, 'planned instances of the demo operator');
create temp table ti as
select ti.id, ti.operator_id, v.id as vehicle_id
  from public.trip_instance ti
  join lateral (select id from public.vehicle where operator_id = ti.operator_id order by name limit 1) v on true
 where ti.trip_id = 'd0000000-0000-4000-8000-000000000801';

-- The trip runs and ends an hour ago; the bus was at stop 2 on the way.
update public.trip_instance set vehicle_id = (select vehicle_id from ti), status = 'active', started_at = now() - interval '2 hours'
 where id = (select id from ti);
update public.stop_event set state = 'departed', arrived_at = now() - interval '110 minutes', departed_at = now() - interval '109 minutes'
 where trip_instance_id = (select id from ti) and stop_sequence = 2;
update public.trip_instance set status = 'completed', ended_at = now() - interval '1 hour' where id = (select id from ti);

create temp table first_build as
select stops, position_count from public.trip_track where trip_instance_id = (select id from ti);
select is(jsonb_array_length((select stops from first_build)), 6, 'the first build has the six stops');
select is(
  (select (e ->> 'stop_id')::uuid from first_build, jsonb_array_elements(stops) e where (e ->> 'sequence')::int = 2),
  (select stop_id from public.pattern_stop where pattern_id = 'd0000000-0000-4000-8000-000000000301' and stop_sequence = 2),
  'sequence 2 is the pattern''s second stop'
);

-- An editor puts a new stop second; the later stops move on by one.
insert into public.stop (id, operator_id, name, location)
select 'a7000000-0000-4000-8000-000000000001', operator_id, '{"en": "New stop"}', 'SRID=4326;POINT(135.19 34.69)' from ti;
select lives_ok($$
  select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, null, (
    select jsonb_agg(x.s order by x.o) from (
      select ps.stop_sequence * 10 as o, jsonb_build_object('stop_sequence', ps.stop_sequence, 'stop_id', ps.stop_id,
               'arrival_offset', ps.arrival_offset, 'departure_offset', ps.departure_offset) as s
        from public.pattern_stop ps where ps.pattern_id = 'd0000000-0000-4000-8000-000000000301'
      union all
      select 15, jsonb_build_object('stop_sequence', null, 'stop_id', 'a7000000-0000-4000-8000-000000000001',
               'arrival_offset', ps.departure_offset, 'departure_offset', ps.departure_offset)
        from public.pattern_stop ps where ps.pattern_id = 'd0000000-0000-4000-8000-000000000301' and ps.stop_sequence = 1) x))
  $$, 'the pattern is edited after the trip');
select is(
  (select stop_id from public.pattern_stop where pattern_id = 'd0000000-0000-4000-8000-000000000301' and stop_sequence = 2),
  'a7000000-0000-4000-8000-000000000001'::uuid, 'sequence 2 of the pattern is the new stop now'
);

-- The phone's queued positions arrive: the hourly job builds the track again.
update public.trip_track set built_at = now() - interval '30 minutes' where trip_instance_id = (select id from ti);
insert into public.recent_position (operator_id, vehicle_id, fix_time, device_id, phase, trip_instance_id, location)
select ti.operator_id, ti.vehicle_id, now() - interval '100 minutes' + make_interval(secs => i * 10),
       'bpv-0123456789abcdef0123456789abcdef', 'after_trip', ti.id,
       extensions.st_setsrid(extensions.st_makepoint(135.19 + i * 0.001, 34.69), 4326)::extensions.geography
  from ti, generate_series(1, 5) i;
select private.purge_positions();
select is(
  (select position_count from public.trip_track where trip_instance_id = (select id from ti)),
  (select position_count + 5 from first_build), 'the track was built again with the late positions'
);
select is(
  (select stops from public.trip_track where trip_instance_id = (select id from ti)),
  (select stops from first_build), '… and every time is still at the stop it was at'
);

-- What changed in the stop events still gets through.
update public.stop_event set state = 'departed', arrived_at = now() - interval '90 minutes', departed_at = now() - interval '89 minutes'
 where trip_instance_id = (select id from ti) and stop_sequence = 3;
select private.archive_trip_track((select id from ti));
select results_eq(
  $$ select e -> 'stop_id', e ->> 'state' from public.trip_track, jsonb_array_elements(stops) e
      where trip_instance_id = (select id from ti) and (e ->> 'sequence')::int = 3 $$,
  $$ select e -> 'stop_id', 'departed'::text from first_build, jsonb_array_elements(stops) e where (e ->> 'sequence')::int = 3 $$,
  'a stop time that arrives late is added, at the same stop'
);

select * from finish();
rollback;
