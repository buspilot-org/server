-- Save a pattern's stops in one transaction (server#75) and trip instances
-- that follow the edit (server#76): 20261212100000_save_pattern_stops.sql.
-- Uses the demo operator from seed.sql: route 101, pattern 301 =
-- 1:201, 2:202, 3:203, 4:204, 5:202 (loop), 6:205; trips 801 and 802.
-- Deferred checks run at commit; the test fires them with SET CONSTRAINTS
-- ALL IMMEDIATE.
begin;
create extension if not exists pgtap with schema extensions;
select plan(55);

-- p_stops from 'seq/stop/arrival/departure, …' (seq '-' = new; stop = the
-- last three digits of a demo stop id).
create function pg_temp.st(spec text) returns jsonb language sql as $$
  select jsonb_agg(jsonb_build_object(
           'stop_sequence', case when p[1] = '-' then null else p[1]::integer end,
           'stop_id', ('d0000000-0000-4000-8000-000000000' || p[2])::uuid,
           'arrival_offset', p[3]::integer,
           'departure_offset', p[4]::integer) order by o)
    from unnest(string_to_array(spec, ',')) with ordinality as x (item, o),
         lateral (select string_to_array(btrim(x.item), '/') as p) y
$$;
-- The pattern as 'seq:stop, …'.
create function pg_temp.stops(p uuid) returns text language sql as $$
  select string_agg(ps.stop_sequence || ':' || right(ps.stop_id::text, 3), ',' order by ps.stop_sequence)
    from public.pattern_stop ps where ps.pattern_id = p
$$;
-- A trip instance's stop events as 'seq:state, …'.
create function pg_temp.events(i uuid) returns text language sql as $$
  select string_agg(se.stop_sequence || ':' || se.state, ',' order by se.stop_sequence)
    from public.stop_event se where se.trip_instance_id = i
$$;
grant execute on all functions in schema pg_temp to authenticated;

-- Staff: an editor and a driver. Rider: a member of audience 601.
insert into auth.users (id) values
  ('e9000000-0000-4000-8000-000000000001'),
  ('e9000000-0000-4000-8000-000000000002');
insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e9000000-0000-4000-8000-000000000001', 'editor'),
  ('d0000000-0000-4000-8000-000000000001', 'e9000000-0000-4000-8000-000000000002', 'driver');
insert into auth.users (id, is_anonymous) values ('f9000000-0000-4000-8000-00000000000a', true);
insert into public.device (id) values ('f9000000-0000-4000-8000-00000000000a');
insert into public.membership (operator_id, device_id, audience_id) values
  ('d0000000-0000-4000-8000-000000000001', 'f9000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-000000000601');

-- The seed's live trips on this pattern are over; only the trips below count.
update public.trip_instance set status = 'completed', ended_at = now()
 where pattern_id = 'd0000000-0000-4000-8000-000000000301' and kind = 'live';
-- Trip instances: Monday 2027-03-01 (801, 802) and Tuesday (801, 802).
select is(private.create_trip_instances('2027-03-01', '2027-03-02'), 4, 'four trip instances, with stop events');
create temp table ti as
select (select id from public.trip_instance where trip_id = 'd0000000-0000-4000-8000-000000000801' and service_date = '2027-03-01') as running,
       (select id from public.trip_instance where trip_id = 'd0000000-0000-4000-8000-000000000802' and service_date = '2027-03-01') as planned,
       (select id from public.trip_instance where trip_id = 'd0000000-0000-4000-8000-000000000801' and service_date = '2027-03-02') as tomorrow,
       (select id from public.trip_instance where trip_id = 'd0000000-0000-4000-8000-000000000802' and service_date = '2027-03-02') as done;
grant select on ti to authenticated;
-- 801 on Monday runs (arrived at stop 1); 802 on Tuesday already ran.
update public.trip_instance set status = 'active', last_confirmed_stop_sequence = 1 where id = (select running from ti);
update public.stop_event set state = 'arrived', arrived_at = now() where trip_instance_id = (select running from ti) and stop_sequence = 1;
update public.trip_instance set status = 'completed' where id = (select done from ti);

-- The rider follows: trip 801 at Motomachi (204), and any route at Sannomiya (203).
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9000000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);
create temp table follow as
select (public.follow_stop('d0000000-0000-4000-8000-000000000204', 'trip', p_trip_id => 'd0000000-0000-4000-8000-000000000801')).id as trip204,
       (public.follow_stop('d0000000-0000-4000-8000-000000000203')).id as stop203;

-- =============================================================================
-- Who may save
-- =============================================================================
select throws_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, 'X',
       pg_temp.st('1/201/0/60, 2/202/300/330')) $$,
  '42501', null, 'a rider cannot save a pattern it can see'
);
select throws_ok(
  $$ select public.save_pattern_stops(null, 'd0000000-0000-4000-8000-000000000101', 'X',
       pg_temp.st('-/201/0/0, -/205/600/600')) $$,
  '42501', null, 'a rider cannot create a pattern'
);
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e9000000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, 'X',
       pg_temp.st('1/201/0/60, 2/202/300/330')) $$,
  '42501', null, 'a driver cannot save a pattern'
);
select throws_ok(
  $$ select public.save_pattern_stops(gen_random_uuid(), null, null, pg_temp.st('-/201/0/0, -/205/600/600')) $$,
  'P0002', 'pattern not found', 'an unknown pattern'
);

-- =============================================================================
-- Editor: checks before anything is written
-- =============================================================================
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e9000000-0000-4000-8000-000000000001", "role": "authenticated"}', true);

select throws_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, null, pg_temp.st('1/201/0/60')) $$,
  '22023', 'a pattern needs at least two stops', 'at least two stops'
);
select throws_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, null, '{"stop_id": 1}') $$,
  '22023', null, 'p_stops must be a list'
);
select throws_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, null,
       pg_temp.st('1/201/0/60, 1/202/300/330')) $$,
  '22023', 'a stop_sequence is listed twice', 'a row listed twice'
);
select throws_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, null,
       pg_temp.st('1/201/0/60, 9/202/300/330')) $$,
  '22023', null, 'a stop_sequence the pattern does not have (changed since loaded)'
);
select throws_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', 'd0000000-0000-4000-8000-0000000001ff', null,
       pg_temp.st('1/201/0/60, 2/202/300/330')) $$,
  '22023', 'the pattern belongs to another route', 'a pattern does not move to another route'
);
select throws_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, '  ',
       pg_temp.st('1/201/0/60, 2/202/300/330')) $$,
  '22023', 'the name is empty', 'an empty name'
);
select throws_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, null,
       pg_temp.st('1/201/0/60, -/2ff/300/330')) $$,
  'P0002', 'stop not found', 'an unknown stop'
);
select throws_ok(
  $$ select public.save_pattern_stops(null, 'd0000000-0000-4000-8000-000000000101', null,
       pg_temp.st('-/201/0/0, -/205/600/600')) $$,
  '22023', null, 'a new pattern needs a name'
);
select throws_ok(
  $$ select public.save_pattern_stops(null, 'd0000000-0000-4000-8000-000000000101', 'New',
       pg_temp.st('1/201/0/0, -/205/600/600')) $$,
  '22023', null, 'a new pattern has no stop_sequence yet'
);
select throws_ok(
  $$ select public.save_pattern_stops(null, 'd0000000-0000-4000-8000-0000000001ff', 'New',
       pg_temp.st('-/201/0/0, -/205/600/600')) $$,
  'P0002', 'route not found', 'a new pattern on an unknown route'
);
select throws_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, null,
       '[{"stop_sequence": 1.5, "stop_id": "d0000000-0000-4000-8000-000000000201", "arrival_offset": 0, "departure_offset": 0},
         {"stop_sequence": null, "stop_id": "d0000000-0000-4000-8000-000000000205", "arrival_offset": 60, "departure_offset": 60}]') $$,
  '22023', null, 'a stop_sequence that is not an integer'
);
select throws_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, null,
       '[{"stop_sequence": 1, "stop_id": "nope", "arrival_offset": 0, "departure_offset": 0},
         {"stop_sequence": null, "stop_id": "d0000000-0000-4000-8000-000000000205", "arrival_offset": 60, "departure_offset": 60}]') $$,
  '22023', null, 'a stop_id that is not a uuid'
);
select throws_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, null,
       pg_temp.st('1/201/0/60, 2/202/300/330'), '2000-01-01T00:00:00Z') $$,
  '40001', 'the pattern changed since it was loaded', 'a save of a list loaded before the pattern last changed'
);

-- =============================================================================
-- While trip 801 runs (Monday)
-- =============================================================================
select throws_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, null,
       pg_temp.st('1/201/0/60, 2/202/300/330, 3/203/540/600, 5/202/1260/1290, 6/205/1500/1500')) $$,
  '55006', null, 'removing a stop is refused while a trip of the pattern runs'
);
select throws_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, null,
       pg_temp.st('1/201/0/60, -/205/100/100, 2/202/300/330, 3/203/540/600, 4/204/900/930, 5/202/1260/1290, 6/205/1500/1500')) $$,
  '55006', null, 'inserting a stop in the middle (renumbering) is refused while it runs'
);
select throws_ok(
  $$ delete from public.pattern_stop where pattern_id = 'd0000000-0000-4000-8000-000000000301' and stop_sequence = 6 $$,
  '55006', null, 'also for a direct delete'
);
select throws_ok(
  $$ insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000301', 0,
             'd0000000-0000-4000-8000-000000000205', 0, 0) $$,
  '55006', null, 'and for a direct insert before the running trip''s last stop'
);
select lives_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, 'Morning loop',
       pg_temp.st('1/201/0/60, 2/202/300/330, 3/203/540/600, 4/204/900/930, 5/202/1260/1290, 6/205/1500/1560, -/201/1800/1800')) $$,
  'new times and a stop added after the last one are fine while it runs'
);
set constraints all immediate;
set constraints all deferred;
reset role;
select is(pg_temp.stops('d0000000-0000-4000-8000-000000000301'), '1:201,2:202,3:203,4:204,5:202,6:205,7:201', 'the stop is added as 7');
select is((select departure_offset from public.pattern_stop where pattern_id = 'd0000000-0000-4000-8000-000000000301' and stop_sequence = 6),
  1560, 'and the new time is saved');
select is(pg_temp.events((select running from ti)), '1:arrived,2:upcoming,3:upcoming,4:upcoming,5:upcoming,6:upcoming,7:upcoming',
  'the running trip keeps its stop events and gets one for the added stop');
select is(pg_temp.events((select planned from ti)), '1:upcoming,2:upcoming,3:upcoming,4:upcoming,5:upcoming,6:upcoming,7:upcoming',
  'a planned trip gets the added stop');
select is(pg_temp.events((select done from ti)), '1:upcoming,2:upcoming,3:upcoming,4:upcoming,5:upcoming,6:upcoming',
  'a completed trip keeps its history');
select ok((select dist_along_shape is not null from public.pattern_stop
            where pattern_id = 'd0000000-0000-4000-8000-000000000301' and stop_sequence = 6),
  'a kept stop keeps its dist_along_shape');

-- Trip 801 ends. A planned trip with leftovers of a released live run (an
-- approaching stop, a last confirmed stop) is rebuilt by the next edit.
update public.trip_instance set status = 'completed' where id = (select running from ti);
update public.stop_event set state = 'approaching' where trip_instance_id = (select tomorrow from ti) and stop_sequence = 2;
update public.trip_instance set last_confirmed_stop_sequence = 1 where id = (select tomorrow from ti);
insert into public.alert_delivery (operator_id, subscription_id, trip_instance_id, stop_sequence, kind)
select 'd0000000-0000-4000-8000-000000000001', (select stop203 from follow), (select tomorrow from ti), 3, 'approaching';

-- =============================================================================
-- Remove, reorder, replace (no trip runs)
-- =============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e9000000-0000-4000-8000-000000000001", "role": "authenticated"}', true);

-- Motomachi (204) leaves; 205 and the second 202 swap; the added 201 at the
-- end is replaced by 203.
select is(
  public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, ' Morning loop B ',
    pg_temp.st('1/201/0/60, 2/202/300/330, 3/203/540/600, 6/205/1000/1000, 5/202/1260/1290, 7/203/1800/1800')),
  'd0000000-0000-4000-8000-000000000301'::uuid,
  'the save returns the pattern id'
);
reset role;
select is(
  (select stop_id from public.subscription where id = (select trip204 from follow)),
  'd0000000-0000-4000-8000-000000000204'::uuid,
  'before commit, the trip follow at the removed stop is still there'
);
set constraints all immediate;
set constraints all deferred;
select is(pg_temp.stops('d0000000-0000-4000-8000-000000000301'), '1:201,2:202,3:203,4:205,5:202,6:203', 'renumbered 1 … 6 in list order');
select is((select name from public.trip_pattern where id = 'd0000000-0000-4000-8000-000000000301'), 'Morning loop B', 'the name is saved, trimmed');
select ok(
  (select bool_and((dist_along_shape is null) = (stop_sequence = 6)) from public.pattern_stop
    where pattern_id = 'd0000000-0000-4000-8000-000000000301'),
  'dist_along_shape is kept for kept stops, null for the replaced one'
);
select is((select (arrival_offset, departure_offset)::text from public.pattern_stop
            where pattern_id = 'd0000000-0000-4000-8000-000000000301' and stop_sequence = 4),
  '(1000,1000)', 'a moved row takes its new times');
select is(pg_temp.events((select planned from ti)), '1:upcoming,2:upcoming,3:upcoming,4:upcoming,5:upcoming,6:upcoming',
  'a planned trip follows the edit');
select is(pg_temp.events((select tomorrow from ti)), '1:upcoming,2:upcoming,3:upcoming,4:upcoming,5:upcoming,6:upcoming',
  'a planned trip with a stale run is rebuilt: all upcoming');
select is((select last_confirmed_stop_sequence from public.trip_instance where id = (select tomorrow from ti)), null,
  'and has no last confirmed stop');
select is_empty($$ select 1 from public.alert_delivery where trip_instance_id = (select tomorrow from ti) $$,
  'and no alert log under the old numbers');
select is(pg_temp.events((select running from ti)), '1:arrived,2:upcoming,3:upcoming,4:upcoming,5:upcoming,6:upcoming,7:upcoming',
  'the trip that ran keeps its history');
select is_empty($$ select 1 from public.subscription where id = (select trip204 from follow) $$,
  'the trip follow at the removed stop ended at commit');
select is(
  (select reason::text from public.follow_notice where subscription_id = (select trip204 from follow)),
  'trip_skips_stop', 'and the rider is told why'
);
select isnt_empty($$ select 1 from public.subscription where id = (select stop203 from follow) $$,
  'a follow at a stop still on the pattern is kept (renumbering does not touch it)');
select is_empty($$ select 1 from public.follow_notice where subscription_id = (select stop203 from follow) $$,
  'with no notice');

-- A reorder where a kept row is both renumbered and replaced, saved with the
-- pattern's updated_at as loaded. A planned trip whose stop events are all
-- upcoming already is not written to (same numbers).
create temp table before_reorder as
select string_agg(xmin::text, ',' order by stop_sequence) as x
  from public.stop_event where trip_instance_id = (select planned from ti);
create temp table loaded as
select updated_at from public.trip_pattern where id = 'd0000000-0000-4000-8000-000000000301';
grant select on before_reorder, loaded to authenticated;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e9000000-0000-4000-8000-000000000001", "role": "authenticated"}', true);
select lives_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, null,
       pg_temp.st('1/201/0/60, 2/202/300/330, 4/205/540/600, 3/204/1000/1000, 5/202/1260/1290, 6/203/1800/1800'),
       (select updated_at from loaded)) $$,
  'a save with the updated_at it loaded'
);
set constraints all immediate;
set constraints all deferred;
reset role;
select is(pg_temp.stops('d0000000-0000-4000-8000-000000000301'), '1:201,2:202,3:205,4:204,5:202,6:203',
  'the kept 205 moved up, the kept row 3 moved down with a new stop (204)');
select ok(
  (select bool_and((dist_along_shape is null) = (stop_sequence in (4, 6))) from public.pattern_stop
    where pattern_id = 'd0000000-0000-4000-8000-000000000301'),
  'the moved 205 keeps its dist_along_shape; the replaced row has none'
);
select is(
  (select string_agg(xmin::text, ',' order by stop_sequence) from public.stop_event where trip_instance_id = (select planned from ti)),
  (select x from before_reorder),
  'a clean planned trip is not rewritten by a reorder (its stop events carry no stop)'
);

-- =============================================================================
-- A failure leaves nothing changed; a new pattern
-- =============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e9000000-0000-4000-8000-000000000001", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.save_pattern_stops('d0000000-0000-4000-8000-000000000301', null, 'Broken',
       pg_temp.st('5/202/0/0, 1/201/300/330, -/203/600/500')) $$,
  '23514', null, 'a new row departing before it arrives fails the save (after the deletes and moves ran)'
);
select is(pg_temp.stops('d0000000-0000-4000-8000-000000000301'), '1:201,2:202,3:205,4:204,5:202,6:203', 'the stops are unchanged');
select is((select name from public.trip_pattern where id = 'd0000000-0000-4000-8000-000000000301'), 'Morning loop B', 'and so is the name');

create temp table created as
select public.save_pattern_stops(null, 'd0000000-0000-4000-8000-000000000101', 'Afternoon',
         pg_temp.st('-/205/0/0, -/203/300/360, -/201/900/900')) as id;
set constraints all immediate;
set constraints all deferred;
select is(pg_temp.stops((select id from created)), '1:205,2:203,3:201', 'a new pattern with its stops, numbered from 1');
select is((select (route_id, name)::text from public.trip_pattern where id = (select id from created)),
  '(d0000000-0000-4000-8000-000000000101,Afternoon)', 'on the route, with its name');

-- Deleting a pattern while a trip of it runs still works (cascade).
reset role;
update public.trip_instance set status = 'active' where id = (select planned from ti);
select lives_ok(
  $$ delete from public.trip_pattern where id = 'd0000000-0000-4000-8000-000000000301' $$,
  'deleting the whole pattern is not blocked by the running-trip guard'
);
select lives_ok($$ set constraints all immediate $$, 'and passes the checks at commit');

select * from finish();
rollback;
