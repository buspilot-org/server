-- The track of a trip whose bus drove on after its window had closed
-- (20270222100000_late_positions_after_end.sql, server#374). Uses the demo
-- operator from seed.sql (trip 801 of the morning loop).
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
create function pg_temp.pos(p_ago interval, p_phase text, p_trip boolean default true) returns void language sql as $$
  insert into public.recent_position (operator_id, vehicle_id, fix_time, device_id, phase, trip_instance_id, location)
  select ti.operator_id, ti.vehicle_id, now() - p_ago, 'bpv-0123456789abcdef0123456789abcdef', p_phase,
         case when p_trip then ti.id else (select x.id from public.trip_instance x where x.id <> ti.id limit 1) end,
         extensions.st_setsrid(extensions.st_makepoint(135.19 + extract(epoch from p_ago) / 1e6, 34.69), 4326)::extensions.geography
    from ti
$$;

update public.trip_instance set vehicle_id = (select vehicle_id from ti), status = 'active', started_at = now() - interval '3 hours'
 where id = (select id from ti);
select pg_temp.pos('170 minutes', 'on_trip'), pg_temp.pos('160 minutes', 'on_trip');
update public.recent_position set received_at = fix_time;
update public.trip_instance set status = 'completed', ended_at = now() - interval '2 hours' where id = (select id from ti);
create temp table row_before as select t.* from public.trip_instance t where t.id = (select id from ti);
select is(
  (select position_count from public.trip_track where trip_instance_id = (select id from ti)), 2, 'the first track has the two positions');
update public.trip_track set built_at = now() - interval '90 minutes';

-- Nothing of the trip after its end: not built again.
select pg_temp.pos('100 minutes', 'after_trip'), pg_temp.pos('95 minutes', 'on_trip', false);
select private.purge_positions();
select is(
  (select row(position_count, ended_at, built_at)::text from public.trip_track where trip_instance_id = (select id from ti)),
  row(2, now() - interval '2 hours', now() - interval '90 minutes')::text,
  'positions after the end that are not this trip''s change nothing');

-- The bus was still on the trip.
select pg_temp.pos('115 minutes', 'on_trip'), pg_temp.pos('110 minutes', 'on_trip');
select private.purge_positions();
select is(
  (select ended_at from public.trip_track where trip_instance_id = (select id from ti)),
  now() - interval '110 minutes', 'the track ends with the last late position');
select is(
  (select position_count from public.trip_track where trip_instance_id = (select id from ti)), 4, '… and has the late ones');
select is(
  (select t::text from public.trip_instance t where t.id = (select id from ti)), (select r::text from row_before r),
  'the trip itself stays as it ended');

-- More arrive an hour later; once they are deleted the track keeps its end.
update public.trip_track set built_at = now() - interval '1 minute';
select pg_temp.pos('105 minutes', 'on_trip');
select private.purge_positions();
select is(
  (select ended_at from public.trip_track where trip_instance_id = (select id from ti)),
  now() - interval '105 minutes', 'the end moves on with more of them');
delete from public.recent_position where fix_time > now() - interval '116 minutes';
select private.archive_trip_track((select id from ti));
select is(
  (select ended_at from public.trip_track where trip_instance_id = (select id from ti)),
  now() - interval '105 minutes', '… and never moves back');

select * from finish();
rollback;
