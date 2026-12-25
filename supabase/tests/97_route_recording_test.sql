-- The line of a pattern, recorded from one drive (20270316100000_route_recording.sql, server#488).
--
-- Streets (one unit = 0.001 degrees, about 91 m east, 111 m north):
--
--   (0,5) ------ C (10,5)
--     |            |
--   A (0,0) -- D (5,0) -- B (10,0)     depot (-10,0) west of A
--
-- Pattern LOOP: A, B, C, A. Pattern BACK: D, A, driven depot, past D, B, D, A.
begin;
create extension if not exists pgtap with schema extensions;
select plan(77);

insert into auth.users (id, email, is_anonymous) values
  ('ea000000-0000-4000-8000-0000000000e1', 'editor-rec@example.test', false),
  ('ea000000-0000-4000-8000-0000000000d1', 'driver-rec@example.test', false),
  ('ea000000-0000-4000-8000-0000000000e2', 'editor2-rec@example.test', false),
  ('ea000000-0000-4000-8000-0000000000f1', null, true);
insert into public.operator (id, slug, name) values
  ('e0000000-0000-4000-8000-000000000001', 'route-recording', '{"en": "O"}'),
  ('e0000000-0000-4000-8000-000000000002', 'route-recording-2', '{"en": "O2"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('e0000000-0000-4000-8000-000000000001', 'ea000000-0000-4000-8000-0000000000e1', 'editor'),
  ('e0000000-0000-4000-8000-000000000001', 'ea000000-0000-4000-8000-0000000000d1', 'driver'),
  ('e0000000-0000-4000-8000-000000000002', 'ea000000-0000-4000-8000-0000000000e2', 'editor');
insert into public.vehicle (id, operator_id, name) values
  ('e5000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000001', 'V1'),
  ('e5000000-0000-4000-8000-000000000002', 'e0000000-0000-4000-8000-000000000001', 'V2');
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('e0000000-0000-4000-8000-000000000001', 'ea000000-0000-4000-8000-0000000000d1', 'e5000000-0000-4000-8000-000000000001');
insert into public.stop (id, operator_id, name, location) values
  ('e2000000-0000-4000-8000-00000000000a', 'e0000000-0000-4000-8000-000000000001', '{"en": "A"}', 'SRID=4326;POINT(135.700 35.0001)'),
  ('e2000000-0000-4000-8000-00000000000b', 'e0000000-0000-4000-8000-000000000001', '{"en": "B"}', 'SRID=4326;POINT(135.710 35.000)'),
  ('e2000000-0000-4000-8000-00000000000c', 'e0000000-0000-4000-8000-000000000001', '{"en": "C"}', 'SRID=4326;POINT(135.710 35.005)'),
  ('e2000000-0000-4000-8000-00000000000d', 'e0000000-0000-4000-8000-000000000001', '{"en": "D"}', 'SRID=4326;POINT(135.705 35.000)');
insert into public.route (id, operator_id, name, visibility) values
  ('e1000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000001', '{"en": "R"}', 'public'),
  ('e1000000-0000-4000-8000-000000000002', 'e0000000-0000-4000-8000-000000000001', '{"en": "Other"}', 'public');
insert into public.shape (id, operator_id, geom, source) values
  ('e7000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000001', 'SRID=4326;LINESTRING(135.7 35.0, 135.71 35.0)', 'drawn');
-- 1 LOOP; 2 the same stops; 3 the same stops, archived; 4 the same stops with
-- a drawn line; 5 the same stops, other route; 6 the stops in another order;
-- 7 BACK; 8 one stop.
insert into public.trip_pattern (id, operator_id, route_id, name, archived_at, shape_id)
select ('e3000000-0000-4000-8000-00000000000' || x.n)::uuid, 'e0000000-0000-4000-8000-000000000001',
       ('e1000000-0000-4000-8000-00000000000' || x.route)::uuid, 'P' || x.n, x.archived, x.shape::uuid
  from (values (1, 1, null::timestamptz, null), (2, 1, null, null), (3, 1, now(), null),
               (4, 1, null, 'e7000000-0000-4000-8000-000000000001'), (5, 2, null, null), (6, 1, null, null),
               (7, 1, null, null), (8, 1, null, null)) as x (n, route, archived, shape);
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
select 'e0000000-0000-4000-8000-000000000001', ('e3000000-0000-4000-8000-00000000000' || p.n)::uuid,
       -- Numbers differ between patterns with the same stops.
       s.i * case when p.n = 2 then 10 else 1 end, ('e2000000-0000-4000-8000-00000000000' || s.stop)::uuid, s.i * 60, s.i * 60
  from (values (1, 'abca'), (2, 'abca'), (3, 'abca'), (4, 'abca'), (5, 'abca'), (6, 'acba'), (7, 'da'), (8, 'a')) as p (n, stops)
 cross join lateral regexp_split_to_table(p.stops, '') with ordinality as s (stop, i);

create function pg_temp.act_as(p_user text) returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims', json_build_object('sub', 'ea000000-0000-4000-8000-0000000000' || p_user, 'role', 'authenticated')::text, true)
$$;
-- The engine's part: the bus drives (x, y, seconds since the start) and the trip ends.
create function pg_temp.drive(p_trip uuid, p_points double precision[][], p_status text default 'completed', p_hours integer default 1) returns void
language plpgsql as $$
declare v_start timestamptz := now() - make_interval(hours => p_hours); v_end timestamptz;
begin
  update public.trip_instance set status = 'active', started_at = v_start where id = p_trip;
  for i in 1 .. array_length(p_points, 1) loop
    v_end := v_start + make_interval(secs => p_points[i][3]);
    insert into public.recent_position (operator_id, vehicle_id, fix_time, device_id, phase, trip_instance_id, location)
    select ti.operator_id, ti.vehicle_id, v_end, 'phone', 'on_trip', ti.id,
           extensions.st_setsrid(extensions.st_makepoint(135.7 + p_points[i][1] / 1000, 35 + p_points[i][2] / 1000), 4326)::extensions.geography
      from public.trip_instance ti where ti.id = p_trip;
  end loop;
  update public.trip_instance set status = p_status::public.trip_instance_status, ended_at = v_end where id = p_trip;
end $$;
create function pg_temp.saw(p_trip uuid, p_seq integer, p_from integer, p_to integer, p_hours integer) returns void language sql as $$
  update public.stop_event set state = 'departed', arrived_at = now() - make_interval(hours => p_hours) + make_interval(secs => p_from),
         departed_at = now() - make_interval(hours => p_hours) + make_interval(secs => p_to)
   where trip_instance_id = p_trip and stop_sequence = p_seq
$$;
create function pg_temp.t(p_name text) returns uuid language sql as $$ select (current_setting(p_name)::jsonb ->> 'trip_instance_id')::uuid $$;
create function pg_temp.r(p_name text) returns uuid language sql as $$ select (current_setting(p_name)::jsonb ->> 'id')::uuid $$;

-- Rights -----------------------------------------------------------------------
select ok(not has_function_privilege('anon', f, 'execute'), 'anon may not run ' || f)
  from unnest(array['public.start_route_recording(uuid, uuid, date)', 'public.route_recording_line(uuid)',
                    'public.accept_route_recording(uuid, text)', 'public.discard_route_recording(uuid)']) f;
select ok(not has_table_privilege('authenticated', 'public.route_recording', 'update'), 'no direct update');
select ok(not has_table_privilege('authenticated', 'public.route_recording', 'delete'), 'no direct delete');
select ok(not has_any_column_privilege('authenticated', 'public.route_recording', 'insert'), 'no direct insert: a trip that was not made for it cannot be tied to a pattern');

-- Start ------------------------------------------------------------------------
select pg_temp.act_as('d1');
select lives_ok($$ select set_config('test.a', public.start_route_recording('e3000000-0000-4000-8000-000000000001', 'e5000000-0000-4000-8000-000000000001')::text, true) $$,
  'a driver starts a recording with their bus');
select is(current_setting('test.a')::jsonb ->> 'status', 'started', 'it is new');
select is(public.start_route_recording('e3000000-0000-4000-8000-000000000001', 'e5000000-0000-4000-8000-000000000001') - 'status',
  current_setting('test.a')::jsonb - 'status', 'asked again: the same recording');
select throws_ok($$ select public.start_route_recording('e3000000-0000-4000-8000-000000000001', 'e5000000-0000-4000-8000-000000000002') $$,
  '42501', null, 'not with a bus they do not drive');
select throws_ok($$ select public.start_route_recording('e3000000-0000-4000-8000-000000000001', null) $$, '22023', null, 'a vehicle is needed');
select throws_ok($$ select public.start_route_recording('e3000000-0000-4000-8000-000000000003', 'e5000000-0000-4000-8000-000000000001') $$, '55000', null, 'not on an archived pattern');
select throws_ok($$ select public.start_route_recording('e3000000-0000-4000-8000-000000000008', 'e5000000-0000-4000-8000-000000000001') $$, '22023', null, 'not with one stop');
select throws_ok($$ select public.start_route_recording('e3000000-0000-4000-8000-0000000000ff', 'e5000000-0000-4000-8000-000000000001') $$, 'P0002', null, 'not on an unknown pattern');
select is((select status::text from public.route_recording where id = pg_temp.r('test.a')), 'recording', 'the driver reads its state');
select is((select created_by from public.route_recording where id = pg_temp.r('test.a')), 'ea000000-0000-4000-8000-0000000000d1'::uuid, 'and who started it is kept');
select throws_ok($$ select public.route_recording_line(pg_temp.r('test.a')) $$, '42501', null, 'the line is for owners and editors');
select throws_ok($$ select public.discard_route_recording(pg_temp.r('test.a')) $$, '42501', null, 'so is the decision');
select throws_ok($$ select public.save_live_trip(p_operator_id => 'e0000000-0000-4000-8000-000000000001', p_title => '{"en": "x"}',
  p_vehicle_id => 'e5000000-0000-4000-8000-000000000001', p_pattern_id => 'e3000000-0000-4000-8000-000000000001') $$,
  '22023', 'the pattern has no shape', 'an ordinary live trip still needs the line');

select pg_temp.act_as('e2');
select throws_ok($$ select public.start_route_recording('e3000000-0000-4000-8000-000000000001', 'e5000000-0000-4000-8000-000000000001') $$,
  '42501', null, 'another operator''s editor may not start one');
select is((select count(*)::integer from public.route_recording), 0, 'nor see one');
select throws_ok($$ insert into public.route_recording (operator_id, pattern_id, trip_instance_id)
  select 'e0000000-0000-4000-8000-000000000001', 'e3000000-0000-4000-8000-000000000001', pg_temp.t('test.a') $$, '42501', null, 'nor write one');

select pg_temp.act_as('f1');
select is((select count(*)::integer from public.trip_instance where id = pg_temp.t('test.a')), 0, 'riders do not see the trip, though the route is public');

reset role;
select results_eq(
  $$ select tis.stop_sequence, tis.stop_id, tis.planned_arrival from public.trip_instance_stop tis where tis.trip_instance_id = pg_temp.t('test.a') order by 1 $$,
  $$ select ps.stop_sequence, ps.stop_id, null::timestamptz from public.pattern_stop ps where ps.pattern_id = 'e3000000-0000-4000-8000-000000000001' order by 1 $$,
  'the trip has the pattern''s stops, without times');

-- The line ---------------------------------------------------------------------
select pg_temp.act_as('e1');
select throws_ok($$ select public.route_recording_line(pg_temp.r('test.a')) $$, '55000', null, 'no line before the drive has ended');
reset role;
-- From the depot past A; GPS noise while standing at B; one wild position; a
-- point every 20 s; back to the depot.
select pg_temp.drive(pg_temp.t('test.a'), array[
  [-10,0,0],[-5,0,60],[0,0,120],[5,0,180],[10,0,240],[10.03,0.02,260],[9.97,0.03,280],[10,0.01,300],[60,40,310],
  [10,2.5,340],[10,5,380],[5,5,440],[0,5,500],[0,2.5,540],[0,0,580],[-5,0,640],[-10,0,700]]::double precision[][]);
select is((select status::text from public.route_recording where id = pg_temp.r('test.a')), 'review', 'after the drive somebody has to look');

select pg_temp.act_as('e1');
select set_config('test.line', public.route_recording_line(pg_temp.r('test.a'))::text, true);
select is(current_setting('test.line')::jsonb ->> 'problem', null, 'the line is fit for use');
select is(jsonb_array_length(current_setting('test.line')::jsonb -> 'stops'), 4, 'four stops');
-- 10 units east are 913 m, 5 units north 555 m.
select ok((current_setting('test.line')::jsonb ->> 'length_m')::numeric between 2900 and 2970,
  'from the first stop to the last, without depot, noise and wild position: ' || (current_setting('test.line')::jsonb ->> 'length_m'));
select results_eq(
  $$ select round((s ->> 'dist_m')::numeric, -2) from jsonb_array_elements(current_setting('test.line')::jsonb -> 'stops') s $$,
  $$ values (0::numeric), (900), (1500), (2900) $$, 'the stops in order; the stop served twice at both ends');
select ok((select bool_and((s ->> 'off_m')::numeric <= 12) from jsonb_array_elements(current_setting('test.line')::jsonb -> 'stops') s), 'each near the line');
select is(current_setting('test.line')::jsonb -> 'pattern_ids',
  '["e3000000-0000-4000-8000-000000000001", "e3000000-0000-4000-8000-000000000002"]'::jsonb,
  'also for the pattern with the same stops: not archived, without a line, on this route, in this order');
select is(public.route_recording_line(pg_temp.r('test.a')), current_setting('test.line')::jsonb, 'the same answer again');

-- Decide -----------------------------------------------------------------------
select throws_ok($$ select public.accept_route_recording(pg_temp.r('test.a'), 'other') $$, '40001', null, 'only the line that was looked at');
select throws_ok($$ select public.accept_route_recording(pg_temp.r('test.a'), null) $$, '40001', null, 'a version is needed');
select pg_temp.act_as('d1');
select throws_ok($$ select public.accept_route_recording(pg_temp.r('test.a'), current_setting('test.line')::jsonb ->> 'version') $$, '42501', null, 'not by a driver');
select pg_temp.act_as('e2');
select throws_ok($$ select public.accept_route_recording(pg_temp.r('test.a'), current_setting('test.line')::jsonb ->> 'version') $$, '42501', null, 'not by another operator');
reset role;
-- A stop moves after the look.
update public.stop set location = 'SRID=4326;POINT(135.712 35.007)' where id = 'e2000000-0000-4000-8000-00000000000c';
select pg_temp.act_as('e1');
select throws_ok($$ select public.accept_route_recording(pg_temp.r('test.a'), current_setting('test.line')::jsonb ->> 'version') $$, '40001', null, 'a stop moved: look again');
select set_config('test.miss', public.route_recording_line(pg_temp.r('test.a'))::text, true);
select is(current_setting('test.miss')::jsonb ->> 'problem', 'stops_missed', 'the drive missed the moved stop');
select is(current_setting('test.miss')::jsonb #> '{stops,2,dist_m}', 'null'::jsonb, 'it has no place on the line');
select is(round((current_setting('test.miss')::jsonb #>> '{stops,3,dist_m}')::numeric, -2), 2900::numeric, 'the others keep theirs');
select throws_ok($$ select public.accept_route_recording(pg_temp.r('test.a'), current_setting('test.miss')::jsonb ->> 'version') $$, '23514', null, 'such a line cannot be used');
reset role;
update public.stop set location = 'SRID=4326;POINT(135.710 35.005)' where id = 'e2000000-0000-4000-8000-00000000000c';

-- A trip of the other pattern runs.
insert into public.trip_instance (id, operator_id, service_date, kind, title, pattern_id, status, started_at)
values ('e8000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000001', current_date, 'live', '{"en": "x"}', 'e3000000-0000-4000-8000-000000000002', 'active', now());
select pg_temp.act_as('e1');
select throws_ok($$ select public.accept_route_recording(pg_temp.r('test.a'), current_setting('test.line')::jsonb ->> 'version') $$, '55006', null, 'not while a trip of these patterns runs');
reset role;
delete from public.trip_instance where id = 'e8000000-0000-4000-8000-000000000001';

select pg_temp.act_as('e1');
select lives_ok($$ select set_config('test.ok', public.accept_route_recording(pg_temp.r('test.a'), current_setting('test.line')::jsonb ->> 'version')::text, true) $$, 'an editor accepts it');
select results_eq(
  $$ select name from public.trip_pattern where shape_id = (current_setting('test.ok')::jsonb ->> 'shape_id')::uuid order by name $$,
  $$ values ('P1'), ('P2') $$, 'both patterns have the line; the drawn one and the others stay as they were');
select results_eq(
  $$ select round(dist_along_shape::numeric, 1) from public.pattern_stop where pattern_id = 'e3000000-0000-4000-8000-000000000002' order by stop_sequence $$,
  $$ select (s ->> 'dist_m')::numeric from jsonb_array_elements(current_setting('test.line')::jsonb -> 'stops') s $$, 'with the stops'' places on it');
select is((select source::text || ' ' || round(extensions.st_length(geom)::numeric) from public.shape where id = (current_setting('test.ok')::jsonb ->> 'shape_id')::uuid),
  'recording ' || (current_setting('test.line')::jsonb ->> 'length_m'), 'the shape is the line that was looked at');
select is((select status::text || ' ' || decided_by::text from public.route_recording where id = pg_temp.r('test.a')), 'converted ea000000-0000-4000-8000-0000000000e1', 'who decided is kept');
select throws_ok($$ select public.accept_route_recording(pg_temp.r('test.a'), current_setting('test.line')::jsonb ->> 'version') $$, '55000', null, 'only once');
select throws_ok($$ select public.discard_route_recording(pg_temp.r('test.a')) $$, '55000', null, 'a line in use is not discarded');

-- Recorded again: a road changed -------------------------------------------------
select set_config('test.b', public.start_route_recording('e3000000-0000-4000-8000-000000000002', 'e5000000-0000-4000-8000-000000000002')::text, true);
reset role;
select pg_temp.drive(pg_temp.t('test.b'), array[[0,0,0],[5,-1,60],[10,0,120],[10,5,180],[0,5,300],[0,0,400]]::double precision[][]);
select pg_temp.act_as('e1');
select set_config('test.line2', public.route_recording_line(pg_temp.r('test.b'))::text, true);
select lives_ok($$ select set_config('test.ok2', public.accept_route_recording(pg_temp.r('test.b'), current_setting('test.line2')::jsonb ->> 'version')::text, true) $$, 'a pattern with a line is recorded again');
select is((select count(*)::integer from public.trip_pattern where shape_id = (current_setting('test.ok2')::jsonb ->> 'shape_id')::uuid), 2, 'the new line replaces the old one on both patterns');
reset role;
select is((select count(*)::integer from public.shape where id = (current_setting('test.ok')::jsonb ->> 'shape_id')::uuid), 0, 'the old recorded line is gone');
select is((select count(*)::integer from public.route_recording where status = 'converted' and shape_id is null and id = pg_temp.r('test.a')), 1, 'its recording stays');

-- Which pass: the time the engine saw the bus at the stop ------------------------
select pg_temp.act_as('e1');
select set_config('test.c', public.start_route_recording('e3000000-0000-4000-8000-000000000007', 'e5000000-0000-4000-8000-000000000001')::text, true);
reset role;
select pg_temp.saw(pg_temp.t('test.c'), 1, 300, 330, 3);
select pg_temp.saw(pg_temp.t('test.c'), 2, 400, 420, 3);
select pg_temp.drive(pg_temp.t('test.c'), array[[-10,0,0],[5,0,150],[10,0,200],[10,0.3,230],[5,0.3,310],[0,0.3,410],[-3,0.3,440]]::double precision[][], 'completed', 3);
select pg_temp.act_as('e1');
select set_config('test.back', public.route_recording_line(pg_temp.r('test.c'))::text, true);
select is(round((current_setting('test.back')::jsonb ->> 'length_m')::numeric, -1), 460::numeric, 'the first stop is where the bus stood on the way back, not the first pass');

-- The same drive with ten minutes' wait where the bus turns, and a wait before
-- the first stop: the track keeps no point for the end of a wait.
select set_config('test.w', public.start_route_recording('e3000000-0000-4000-8000-000000000007', 'e5000000-0000-4000-8000-000000000002')::text, true);
reset role;
select pg_temp.saw(pg_temp.t('test.w'), 1, 900, 930, 8);
select pg_temp.saw(pg_temp.t('test.w'), 2, 1000, 1020, 8);
select pg_temp.drive(pg_temp.t('test.w'), array[[-10,0,0],[5,0,150],[10,0,200],[10.01,0,500],[10,0.01,800],[10,0.3,830],[5,0.3,910],[0,0.3,1010],[-3,0.3,1040]]::double precision[][], 'completed', 8);
select pg_temp.act_as('e1');
select set_config('test.wait', public.route_recording_line(pg_temp.r('test.w'))::text, true);
select is(round((current_setting('test.wait')::jsonb ->> 'length_m')::numeric, -1), 460::numeric, 'also after a long wait where the bus turned');
-- The other way round: the bus served the stop on the way out, and waited after it.
reset role;
-- Its departure is noted late, after the turn; the way back is nearer to the stop.
select pg_temp.saw(pg_temp.t('test.w'), 1, 140, 210, 8);
update public.stop set location = 'SRID=4326;POINT(135.705 35.0003)' where id = 'e2000000-0000-4000-8000-00000000000d';
select private.archive_trip_track(pg_temp.t('test.w'));
select pg_temp.act_as('e1');
select is(round((public.route_recording_line(pg_temp.r('test.w')) ->> 'length_m')::numeric, -1), 1400::numeric, 'and the first pass, if the bus stood there then');
reset role;
update public.stop set location = 'SRID=4326;POINT(135.705 35.000)' where id = 'e2000000-0000-4000-8000-00000000000d';
select pg_temp.act_as('e1');

-- Late positions ----------------------------------------------------------------
reset role;
insert into public.recent_position (operator_id, vehicle_id, fix_time, received_at, device_id, phase, trip_instance_id, location)
select ti.operator_id, ti.vehicle_id, ti.started_at + interval '360 seconds', now() + interval '1 minute', 'phone', 'on_trip', ti.id, 'SRID=4326;POINT(135.7025 35.0010)'
  from public.trip_instance ti where ti.id = pg_temp.t('test.c');
select private.purge_positions();
select pg_temp.act_as('e1');
select isnt(public.route_recording_line(pg_temp.r('test.c')) ->> 'version', current_setting('test.back')::jsonb ->> 'version', 'a track built again with late positions gives a new line');
select throws_ok($$ select public.accept_route_recording(pg_temp.r('test.c'), current_setting('test.back')::jsonb ->> 'version') $$, '40001', null, 'which has to be looked at');
select lives_ok($$ select public.discard_route_recording(pg_temp.r('test.c')) $$, 'an editor discards a drive');
select lives_ok($$ select public.discard_route_recording(pg_temp.r('test.c')) $$, 'twice is fine');
select is((select shape_id from public.trip_pattern where id = 'e3000000-0000-4000-8000-000000000007'), null, 'the pattern stays without a line');
select throws_ok($$ select public.route_recording_line(pg_temp.r('test.c')) $$, '55000', null, 'a discarded drive has no line any more');

-- Drives that give nothing --------------------------------------------------------
select set_config('test.d', public.start_route_recording('e3000000-0000-4000-8000-000000000007', 'e5000000-0000-4000-8000-000000000001')::text, true);
select isnt(pg_temp.r('test.d'), pg_temp.r('test.c'), 'after a drive has ended, a new one is started');
select public.end_trip_early(pg_temp.t('test.d'));
select is((select status::text from public.route_recording where id = pg_temp.r('test.d')), 'discarded', 'cancelled before it began: nothing to look at');
-- A planned drive follows the pattern; a running one stays as it is ------------------
select set_config('test.p', public.start_route_recording('e3000000-0000-4000-8000-000000000007', 'e5000000-0000-4000-8000-000000000002')::text, true);
reset role;
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
values ('e0000000-0000-4000-8000-000000000001', 'e3000000-0000-4000-8000-000000000007', 3, 'e2000000-0000-4000-8000-00000000000c', 180, 180);
select pg_temp.act_as('e1');
select is(public.start_route_recording('e3000000-0000-4000-8000-000000000007', 'e5000000-0000-4000-8000-000000000002'),
  jsonb_set(current_setting('test.p')::jsonb, '{status}', '"already_started"'), 'a planned drive is found again after the pattern got a stop');
select is((select count(*)::integer from public.trip_instance_stop where trip_instance_id = pg_temp.t('test.p')), 3, 'and has the new stop');
reset role;
update public.trip_instance set status = 'active', started_at = now(), service_date = service_date - 1 where id = pg_temp.t('test.p');
delete from public.pattern_stop where pattern_id = 'e3000000-0000-4000-8000-000000000007' and stop_sequence = 3;
select pg_temp.act_as('e1');
select is(public.start_route_recording('e3000000-0000-4000-8000-000000000007', 'e5000000-0000-4000-8000-000000000002') ->> 'trip_instance_id',
  pg_temp.t('test.p')::text, 'a drive that runs past midnight is found again');
select is((select count(*)::integer from public.trip_instance_stop where trip_instance_id = pg_temp.t('test.p')), 3, 'and keeps its stops');
select is(public.start_route_recording('e3000000-0000-4000-8000-000000000007', 'e5000000-0000-4000-8000-000000000002', current_date + 2) ->> 'status',
  'started', 'another drive can be planned for a later day meanwhile');
select throws_ok($$ select private.add_route_recording('e3000000-0000-4000-8000-000000000007', pg_temp.t('test.p')) $$, 'P0002', null, 'a running trip is not tied to a pattern');
select pg_temp.act_as('e2');
select throws_ok($$ select private.add_route_recording('e3000000-0000-4000-8000-000000000007', pg_temp.t('test.p')) $$, '42501', null, 'nor another operator''s');
select pg_temp.act_as('e1');

select set_config('test.e', public.start_route_recording('e3000000-0000-4000-8000-000000000007', 'e5000000-0000-4000-8000-000000000001')::text, true);
reset role;
select pg_temp.drive(pg_temp.t('test.e'), array[[5,0,0],[5.01,0,60],[5,0.01,120]]::double precision[][], 'cancelled', 5);
select pg_temp.act_as('e1');
select is(public.route_recording_line(pg_temp.r('test.e')) ->> 'problem', 'no_track', 'ended early, the bus never moved');
select is(public.route_recording_line(pg_temp.r('test.e')) -> 'line', 'null'::jsonb, 'no line then');

-- The pattern goes, its recordings with it ------------------------------------------
select lives_ok($$ delete from public.trip_pattern where id = 'e3000000-0000-4000-8000-000000000002' $$, 'a pattern with a recorded line can be deleted');
reset role;
set constraints all immediate;
select is((select count(*)::integer from public.route_recording where id = pg_temp.r('test.b')), 0, 'its recordings go with it');

select * from finish();
rollback;
