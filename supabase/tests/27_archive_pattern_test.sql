-- Archive a route pattern instead of deleting it (server#78):
-- 20261213100000_archive_pattern.sql.
-- Uses the demo operator from seed.sql: route 101 with pattern 301
-- (stops 201–205, trips 801 and 802). Added here: stop 206, route 102
-- (pattern 302: 203, 206) and pattern 303 on route 101 (201, 206), both
-- without timetable trips; a rider of audience 601 sees routes 101 and 102.
-- Deferred checks run at commit; the test fires them with SET CONSTRAINTS
-- ALL IMMEDIATE.
begin;
create extension if not exists pgtap with schema extensions;
select plan(46);

insert into auth.users (id) values
  ('e8000000-0000-4000-8000-000000000001'),
  ('e8000000-0000-4000-8000-000000000002');
insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e8000000-0000-4000-8000-000000000001', 'editor'),
  ('d0000000-0000-4000-8000-000000000001', 'e8000000-0000-4000-8000-000000000002', 'driver');
insert into auth.users (id, is_anonymous) values ('f8000000-0000-4000-8000-00000000000a', true);
insert into public.device (id) values ('f8000000-0000-4000-8000-00000000000a');
insert into public.membership (operator_id, device_id, audience_id) values
  ('d0000000-0000-4000-8000-000000000001', 'f8000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-000000000601');

insert into public.stop (id, operator_id, name, location) values
  ('d0000000-0000-4000-8000-000000000206', 'd0000000-0000-4000-8000-000000000001',
   '{"en": "Harbour", "ja": "港"}', 'SRID=4326;POINT(135.1900 34.6850)');
insert into public.route (id, operator_id, name, short_name) values
  ('d0000000-0000-4000-8000-000000000102', 'd0000000-0000-4000-8000-000000000001', '{"en": "Harbour line", "ja": "港線"}', 'H');
insert into public.audience_route (operator_id, audience_id, route_id) values
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000601', 'd0000000-0000-4000-8000-000000000102');
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('d0000000-0000-4000-8000-000000000302', 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000102', 'Harbour'),
  ('d0000000-0000-4000-8000-000000000303', 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000101', 'Old A');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000302', 1, 'd0000000-0000-4000-8000-000000000203', 0, 0),
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000302', 2, 'd0000000-0000-4000-8000-000000000206', 600, 600),
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000303', 1, 'd0000000-0000-4000-8000-000000000201', 0, 0),
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000303', 2, 'd0000000-0000-4000-8000-000000000206', 900, 900);
-- An extra trip on 302, planned for today.
insert into public.trip_instance (id, operator_id, service_date, kind, pattern_id) values
  ('d0000000-0000-4000-8000-000000000951', 'd0000000-0000-4000-8000-000000000001', current_date, 'live',
   'd0000000-0000-4000-8000-000000000302');
set constraints all immediate;
set constraints all deferred;

-- Archive (or show again) as the current user; the number of rows changed.
create function pg_temp.archive(p uuid, on_ boolean default true) returns integer language plpgsql as $$
declare n integer;
begin
  update public.trip_pattern set archived_at = case when on_ then now() end where id = p;
  get diagnostics n = row_count;
  return n;
end;
$$;
grant execute on all functions in schema pg_temp to authenticated;

create function pg_temp.as_rider() returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims', '{"sub": "f8000000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true)
$$;
create function pg_temp.as_staff(u text) returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true)
$$;

-- The rider follows, before anything is archived:
--   r206: route 101 at Harbour (206)        → only 303 stops there for 101
--   s206: any route at Harbour (206)
--   r203: routes 101 and 102 at Sannomiya (203)
--   t204: trip 801 at Motomachi (204)
select pg_temp.as_rider();
create temp table follow as
select (public.follow_stop('d0000000-0000-4000-8000-000000000206', 'routes', array['d0000000-0000-4000-8000-000000000101'::uuid])).id as r206,
       (public.follow_stop('d0000000-0000-4000-8000-000000000206')).id as s206,
       (public.follow_stop('d0000000-0000-4000-8000-000000000203', 'routes',
          array['d0000000-0000-4000-8000-000000000101'::uuid, 'd0000000-0000-4000-8000-000000000102'::uuid])).id as r203,
       (public.follow_stop('d0000000-0000-4000-8000-000000000204', 'trip', p_trip_id => 'd0000000-0000-4000-8000-000000000801')).id as t204;
select is((select count(*)::integer from public.trip_pattern where id = 'd0000000-0000-4000-8000-000000000303'), 1,
  'the rider sees pattern 303 while it is in use');
reset role;
grant select on follow to authenticated;

-- =============================================================================
-- Who may archive
-- =============================================================================
select has_column('public', 'trip_pattern', 'archived_at', 'trip_pattern.archived_at');

select pg_temp.as_rider();
select is(pg_temp.archive('d0000000-0000-4000-8000-000000000303'), 0, 'a rider cannot archive a pattern');
select pg_temp.as_staff('e8000000-0000-4000-8000-000000000002');
select is(pg_temp.archive('d0000000-0000-4000-8000-000000000303'), 0, 'a driver cannot archive a pattern');
reset role;
select is((select archived_at from public.trip_pattern where id = 'd0000000-0000-4000-8000-000000000303'), null,
  'still in use');

-- =============================================================================
-- Archive only an unused pattern
-- =============================================================================
select pg_temp.as_staff('e8000000-0000-4000-8000-000000000001');
select throws_ok($$ select pg_temp.archive('d0000000-0000-4000-8000-000000000301') $$,
  '55006', 'pattern in use by timetable trips', 'a pattern with timetable trips cannot be archived');
select throws_ok($$ select pg_temp.archive('d0000000-0000-4000-8000-000000000302') $$,
  '55006', 'pattern has planned or running trips', 'a pattern with a planned run cannot be archived');
reset role;
update public.trip_instance set status = 'active' where id = 'd0000000-0000-4000-8000-000000000951';
select pg_temp.as_staff('e8000000-0000-4000-8000-000000000001');
select throws_ok($$ select pg_temp.archive('d0000000-0000-4000-8000-000000000302') $$,
  '55006', 'pattern has planned or running trips', 'nor one with a running trip');
reset role;
-- A run planned for a day long past that never started does not count.
update public.trip_instance set service_date = current_date - 3, status = 'planned' where id = 'd0000000-0000-4000-8000-000000000951';

-- =============================================================================
-- Archive 303: route 101 no longer stops at Harbour
-- =============================================================================
select pg_temp.as_staff('e8000000-0000-4000-8000-000000000001');
select is(pg_temp.archive('d0000000-0000-4000-8000-000000000303'), 1, 'an editor archives an unused pattern');
select isnt((select archived_at from public.trip_pattern where id = 'd0000000-0000-4000-8000-000000000303'), null,
  'archived_at is set');
select is((select count(*)::integer from public.trip_pattern where id = 'd0000000-0000-4000-8000-000000000303'), 1,
  'staff still see the archived pattern');
select is((select count(*)::integer from public.pattern_stop where pattern_id = 'd0000000-0000-4000-8000-000000000303'), 2,
  'and its stops');
reset role;
set constraints all immediate;
set constraints all deferred;

select is((select count(*)::integer from public.subscription where id = (select r206 from follow)), 0,
  'a route follow whose route no longer stops there ends at commit');
select is((select kind || '/' || reason from public.follow_notice where subscription_id = (select r206 from follow)), 'ended/routes_gone',
  'the rider is told (routes_gone)');
select is((select count(*)::integer from public.subscription where id = (select s206 from follow)), 1,
  'a stop follow stays while a visible route still stops there');
select is((select count(*)::integer from public.follow_notice where subscription_id = (select s206 from follow)), 0,
  'without a notice');

select pg_temp.as_rider();
select is((select count(*)::integer from public.trip_pattern where id = 'd0000000-0000-4000-8000-000000000303'), 0,
  'the rider no longer sees the archived pattern');
select is((select count(*)::integer from public.pattern_stop where pattern_id = 'd0000000-0000-4000-8000-000000000303'), 0,
  'nor its stops');
select is((select count(*)::integer from public.stop where id = 'd0000000-0000-4000-8000-000000000206'), 1,
  'Harbour stays visible: pattern 302 still stops there');
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000206', 'routes', array['d0000000-0000-4000-8000-000000000101'::uuid]) $$,
  '42501', null, 'route 101 cannot be followed at Harbour any more');
reset role;

-- =============================================================================
-- No new trips or runs on an archived pattern
-- =============================================================================
select pg_temp.as_staff('e8000000-0000-4000-8000-000000000001');
select throws_ok(
  $$ insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000303',
             'd0000000-0000-4000-8000-000000000501', 9 * 3600) $$,
  '55000', 'pattern archived', 'no new timetable trip on an archived pattern');
select throws_ok(
  $$ update public.trip set pattern_id = 'd0000000-0000-4000-8000-000000000303' where id = 'd0000000-0000-4000-8000-000000000802' $$,
  '55000', 'pattern archived', 'no trip moves onto an archived pattern');
select throws_ok(
  $$ insert into public.trip_instance (operator_id, service_date, kind, pattern_id)
     values ('d0000000-0000-4000-8000-000000000001', current_date, 'live', 'd0000000-0000-4000-8000-000000000303') $$,
  '55000', 'pattern archived', 'no new run on an archived pattern');
reset role;
select lives_ok(
  $$ insert into public.trip_instance (operator_id, service_date, kind, pattern_id, status)
     values ('d0000000-0000-4000-8000-000000000001', current_date - 30, 'live', 'd0000000-0000-4000-8000-000000000303', 'completed') $$,
  'history can still be written (a completed run)');
select pg_temp.as_staff('e8000000-0000-4000-8000-000000000001');
select lives_ok(
  $$ update public.trip_pattern set name = 'Old A (2026)' where id = 'd0000000-0000-4000-8000-000000000303' $$,
  'the name of an archived pattern can still change');
reset role;

-- =============================================================================
-- Archive 302: no pattern in use stops at Harbour, route 102 leaves Sannomiya
-- =============================================================================
select pg_temp.as_staff('e8000000-0000-4000-8000-000000000001');
select is(pg_temp.archive('d0000000-0000-4000-8000-000000000302'), 1,
  'a run planned for a day long past does not hold the archive');
reset role;
set constraints all immediate;
set constraints all deferred;

select is((select array_agg(route_id::text) from public.subscription_route where subscription_id = (select r203 from follow)),
  array['d0000000-0000-4000-8000-000000000101'],
  'a follow of two routes keeps the one that still stops there');
select is((select kind || '/' || reason || '/' || route_ids::text from public.follow_notice where subscription_id = (select r203 from follow)),
  'narrowed/route_removed/{d0000000-0000-4000-8000-000000000102}',
  'the rider is told which route no longer stops there');
select is((select count(*)::integer from public.subscription where id = (select s206 from follow)), 1,
  'a stop follow stays when no route stops there for a while');
select is((select count(*)::integer from public.follow_notice where subscription_id = (select s206 from follow)), 0,
  'without a notice');
select is((select count(*)::integer from public.subscription where id = (select t204 from follow)), 1,
  'a trip follow on a pattern in use is untouched');

select pg_temp.as_rider();
select is((select count(*)::integer from public.stop where id = 'd0000000-0000-4000-8000-000000000206'), 0,
  'a stop that only archived patterns use is hidden from riders, like one no pattern uses');
select is((select count(*)::integer from public.my_routes() where id = 'd0000000-0000-4000-8000-000000000102'), 1,
  'route 102 stays in the rider''s routes (audience), without patterns');
select is((select count(*)::integer from public.trip_pattern where route_id = 'd0000000-0000-4000-8000-000000000102'), 0,
  'route 102 shows no pattern to the rider');
reset role;

-- The scheduler skips an archived pattern. That state cannot be reached
-- through the guards, so set it with triggers off (replica role).
set local session_replication_role = replica;
update public.trip_pattern set archived_at = now() where id = 'd0000000-0000-4000-8000-000000000301';
set local session_replication_role = origin;
select is(private.create_trip_instances('2027-03-03', '2027-03-03'), 0, 'the scheduler makes no runs on an archived pattern');
set local session_replication_role = replica;
update public.trip_pattern set archived_at = null where id = 'd0000000-0000-4000-8000-000000000301';
set local session_replication_role = origin;
select is(private.create_trip_instances('2027-03-03', '2027-03-03'), 2, 'and runs again once it is in use');

-- A scheduled run takes its pattern from its trip (trip_instance_before_write
-- runs before the guard): a run of a trip on an archived pattern is refused.
set local session_replication_role = replica;
update public.trip_pattern set archived_at = now() where id = 'd0000000-0000-4000-8000-000000000301';
set local session_replication_role = origin;
select throws_ok(
  $$ insert into public.trip_instance (operator_id, service_date, kind, trip_id)
     values ('d0000000-0000-4000-8000-000000000001', '2027-03-04', 'scheduled', 'd0000000-0000-4000-8000-000000000801') $$,
  '55000', 'pattern archived', 'a scheduled run of a trip on an archived pattern is refused');
set local session_replication_role = replica;
update public.trip_pattern set archived_at = null where id = 'd0000000-0000-4000-8000-000000000301';
set local session_replication_role = origin;

-- An old plan that never started does not come back on an archived pattern
-- by moving it to today (what save_live_trip does with a new date).
select throws_ok(
  $$ update public.trip_instance set service_date = current_date where id = 'd0000000-0000-4000-8000-000000000951' $$,
  '55000', 'pattern archived', 'a stale plan on an archived pattern cannot move to today');
select lives_ok(
  $$ update public.trip_instance set status = 'cancelled' where id = 'd0000000-0000-4000-8000-000000000951' $$,
  'it can still be cancelled');

-- Trips moved to another pattern: their runs planned before the move still
-- name the old pattern, and do not hold its archive.
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('d0000000-0000-4000-8000-000000000304', 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000101', 'New A');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000304', 1, 'd0000000-0000-4000-8000-000000000201', 0, 0),
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000304', 2, 'd0000000-0000-4000-8000-000000000205', 900, 900);
update public.trip set pattern_id = 'd0000000-0000-4000-8000-000000000304'
 where pattern_id = 'd0000000-0000-4000-8000-000000000301';
select ok((select count(*) from public.trip_instance
            where pattern_id = 'd0000000-0000-4000-8000-000000000301' and status = 'planned' and trip_id is not null) > 0,
  'runs planned before the move still name the old pattern');
select pg_temp.as_staff('e8000000-0000-4000-8000-000000000001');
select is(pg_temp.archive('d0000000-0000-4000-8000-000000000301'), 1,
  'the old pattern can be archived once its trips moved on');
reset role;

-- =============================================================================
-- Show again
-- =============================================================================
select pg_temp.as_staff('e8000000-0000-4000-8000-000000000001');
select is(pg_temp.archive('d0000000-0000-4000-8000-000000000302', false), 1, 'an editor shows an archived pattern again');
reset role;
set constraints all immediate;
set constraints all deferred;
select pg_temp.as_rider();
select is((select count(*)::integer from public.trip_pattern where id = 'd0000000-0000-4000-8000-000000000302'), 1,
  'the rider sees it again');
select is((select count(*)::integer from public.stop where id = 'd0000000-0000-4000-8000-000000000206'), 1,
  'and its stops');
reset role;
select is((select count(*)::integer from public.subscription where id = (select r206 from follow)), 0,
  'a follow that ended does not come back');
select pg_temp.as_staff('e8000000-0000-4000-8000-000000000001');
select lives_ok(
  $$ insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000302',
             'd0000000-0000-4000-8000-000000000501', 9 * 3600) $$,
  'a pattern in use again gets trips');
reset role;

select * from finish();
rollback;
