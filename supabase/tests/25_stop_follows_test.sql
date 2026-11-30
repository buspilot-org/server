-- Follow a stop (server#73, 20261211100000_stop_follows.sql): scopes,
-- schedules, access, timetable changes and what the rider is told.
-- Uses the demo operator from seed.sql: route 101 (arrival times only for
-- audience 601), pattern 301 = 201, 202, 203, 204, 202 (loop), 205; trips
-- 801 (07:30) and 802 (08:10). Deferred checks run at commit; the test
-- fires them with SET CONSTRAINTS ALL IMMEDIATE.
begin;
create extension if not exists pgtap with schema extensions;
select plan(47);

-- A second, public route R2 (pattern 311: 203, 205) and an invited route R3
-- (pattern 321: 203) that no audience of the devices sees.
insert into public.route (id, operator_id, name, visibility) values
  ('d0000000-0000-4000-8000-0000000001a2', 'd0000000-0000-4000-8000-000000000001', '{"en": "R2"}', 'public'),
  ('d0000000-0000-4000-8000-0000000001a3', 'd0000000-0000-4000-8000-000000000001', '{"en": "R3"}', null);
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('d0000000-0000-4000-8000-000000000311', 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-0000000001a2', 'R2'),
  ('d0000000-0000-4000-8000-000000000321', 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-0000000001a3', 'R3');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000311', 1, 'd0000000-0000-4000-8000-000000000203', 0, 0),
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000311', 2, 'd0000000-0000-4000-8000-000000000205', 600, 600),
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000321', 1, 'd0000000-0000-4000-8000-000000000203', 0, 0);

-- riderA: member of audience 601 (route 101). riderB: no membership.
insert into auth.users (id, is_anonymous) values
  ('f9000000-0000-4000-8000-00000000000a', true),
  ('f9000000-0000-4000-8000-00000000000b', true);
insert into public.device (id) values
  ('f9000000-0000-4000-8000-00000000000a'),
  ('f9000000-0000-4000-8000-00000000000b');
insert into public.membership (operator_id, device_id, audience_id) values
  ('d0000000-0000-4000-8000-000000000001', 'f9000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-000000000601');
insert into auth.users (id) values ('e9000000-0000-4000-8000-000000000001');
insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e9000000-0000-4000-8000-000000000001', 'editor');

-- =============================================================================
-- Scopes and access (riderA)
-- =============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9000000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);

select lives_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000203') $$,
  'scope stop: riderA follows Sannomiya (any route it can see)'
);
select lives_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000203', 'routes',
       array['d0000000-0000-4000-8000-000000000101', 'd0000000-0000-4000-8000-0000000001a2']::uuid[],
       p_schedule => 'weekdays', p_weekdays => 1::smallint | 4::smallint) $$,
  'scope routes: route 101 (member) and public R2, on Monday and Wednesday'
);
select lives_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000204', 'trip', p_trip_id => 'd0000000-0000-4000-8000-000000000801',
       p_schedule => 'once', p_on_date => '2027-03-03') $$,
  'scope trip: the 07:30 trip at Motomachi, once'
);
select lives_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000202', 'routes',
       array['d0000000-0000-4000-8000-000000000101']::uuid[]) $$,
  'scope routes: route 101 at Kitano-zaka (served twice: a loop)'
);
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000203', 'routes',
       array['d0000000-0000-4000-8000-0000000001a3']::uuid[]) $$,
  '42501', null, 'scope routes: not a route the device cannot see (R3)'
);
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000201', 'routes',
       array['d0000000-0000-4000-8000-0000000001a2']::uuid[]) $$,
  '42501', null, 'scope routes: not a route that does not stop there'
);
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000205', 'trip', p_trip_id => gen_random_uuid()) $$,
  '42501', null, 'scope trip: not an unknown trip'
);
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000203', 'routes') $$,
  '22023', null, 'scope routes needs routes'
);
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000203', p_schedule => 'weekdays') $$,
  '23514', null, 'schedule weekdays needs weekdays'
);
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000203', p_schedule => 'once') $$,
  '23514', null, 'schedule once needs a date'
);
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000203', p_trip_id => 'd0000000-0000-4000-8000-000000000801') $$,
  '23514', null, 'scope stop has no trip'
);

-- A routes follow without routes fails at commit.
savepoint no_routes;
insert into public.subscription (operator_id, device_id, scope, stop_id)
values ('d0000000-0000-4000-8000-000000000001', 'f9000000-0000-4000-8000-00000000000a', 'routes', 'd0000000-0000-4000-8000-000000000201');
select throws_ok(
  $$ set constraints all immediate $$,
  '23514', null, 'a routes follow needs at least one route (checked at commit)'
);
rollback to savepoint no_routes;

select is((select count(*) from public.subscription), 4::bigint, 'riderA sees its four follows');
select is((select count(*) from public.subscription_route), 3::bigint, 'and their three chosen routes');
select lives_ok(
  $$ update public.subscription set trigger = 'stops', trigger_value = 2, muted_until = now() + interval '1 hour'
      where stop_id = 'd0000000-0000-4000-8000-000000000203' and scope = 'stop' $$,
  'riderA changes the trigger and mutes a follow'
);
select throws_ok(
  $$ update public.subscription set stop_id = 'd0000000-0000-4000-8000-000000000201'
      where scope = 'stop' $$,
  '42501', null, 'what a follow targets cannot be changed by the rider'
);
select ok(
  (select bool_and(r.id in ('d0000000-0000-4000-8000-000000000101', 'd0000000-0000-4000-8000-0000000001a2'))
     from public.my_routes() r),
  'my_routes: the operator''s routes and the followed public R2, not R3'
);

-- riderB: no membership; only public R2 at Sannomiya.
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9000000-0000-4000-8000-00000000000b", "role": "authenticated", "is_anonymous": true}', true);
select is_empty($$ select 1 from public.subscription $$, 'riderB does not see riderA''s follows');
select is_empty($$ select 1 from public.subscription_route $$, 'riderB does not see riderA''s chosen routes');
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000201') $$,
  'P0002', 'stop not found', 'riderB cannot follow a stop of the invited route only (it does not see the stop)'
);
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000205', 'trip', p_trip_id => 'd0000000-0000-4000-8000-000000000801') $$,
  '42501', null, 'riderB cannot follow a trip of a route it cannot see (at a stop it sees through R2)'
);
select lives_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000205', 'routes',
       array['d0000000-0000-4000-8000-0000000001a2']::uuid[]) $$,
  'riderB follows School on public R2'
);
select lives_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000203') $$,
  'riderB follows Sannomiya (scope stop: it sees R2 there)'
);

-- Staff: no follows, no notices.
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e9000000-0000-4000-8000-000000000001", "role": "authenticated"}', true);
select is_empty(
  $$ select 1 from public.subscription union all select 1 from public.subscription_route
     union all select 1 from public.follow_notice $$,
  'staff read no follows, chosen routes or follow notices'
);

-- =============================================================================
-- Timetable changes (as the editor)
-- =============================================================================

-- A new timetable: pattern 301 is replaced by 302 (same stops, other
-- offsets) and the trips move to it, in several statements.
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('d0000000-0000-4000-8000-000000000302', 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000101', 'A v2');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
select operator_id, 'd0000000-0000-4000-8000-000000000302', stop_sequence, stop_id, arrival_offset + 60, departure_offset + 60
  from public.pattern_stop where pattern_id = 'd0000000-0000-4000-8000-000000000301';
update public.trip set pattern_id = 'd0000000-0000-4000-8000-000000000302'
 where pattern_id = 'd0000000-0000-4000-8000-000000000301';
delete from public.trip_pattern where id = 'd0000000-0000-4000-8000-000000000301';
set constraints all immediate;
set constraints all deferred;
reset role;
select is((select count(*) from public.subscription where device_id = 'f9000000-0000-4000-8000-00000000000a'), 4::bigint,
  'a new timetable keeps every follow (stop, routes, trip)');
select is_empty($$ select 1 from public.follow_notice $$, '... and tells nobody anything');

-- Skipped stop: the 07:30 trip moves to a pattern without Motomachi.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e9000000-0000-4000-8000-000000000001", "role": "authenticated"}', true);
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('d0000000-0000-4000-8000-000000000303', 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000101', 'A short');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
select operator_id, 'd0000000-0000-4000-8000-000000000303', stop_sequence, stop_id, arrival_offset, departure_offset
  from public.pattern_stop where pattern_id = 'd0000000-0000-4000-8000-000000000302' and stop_id <> 'd0000000-0000-4000-8000-000000000204';
update public.trip set pattern_id = 'd0000000-0000-4000-8000-000000000303' where id = 'd0000000-0000-4000-8000-000000000801';
set constraints all immediate;
set constraints all deferred;
reset role;
select results_eq(
  $$ select kind::text, reason::text, scope::text, stop_name ->> 'en', trip_id, trip_start_time, trip_stop_time
       from public.follow_notice $$,
  $$ values ('ended', 'trip_skips_stop', 'trip', 'Motomachi', 'd0000000-0000-4000-8000-000000000801'::uuid, 27000, null::integer) $$,
  'a trip that no longer stops at the followed stop ends the follow, and the rider is told (with the trip''s start)'
);
select ok(
  not exists (select 1 from public.subscription where scope = 'trip'),
  '... the trip follow is gone'
);
select is(
  (select count(*) from public.subscription where device_id = 'f9000000-0000-4000-8000-00000000000a'), 3::bigint,
  'the stop and routes follows stay (another trip of the route still stops there)'
);

-- Some chosen routes stop serving the stop: R2 no longer stops at Sannomiya.
delete from public.pattern_stop
 where pattern_id = 'd0000000-0000-4000-8000-000000000311' and stop_id = 'd0000000-0000-4000-8000-000000000203';
set constraints all immediate;
set constraints all deferred;
select results_eq(
  $$ select kind::text, reason::text, route_ids, route_names from public.follow_notice
      where device_id = 'f9000000-0000-4000-8000-00000000000a' and reason <> 'trip_skips_stop' $$,
  $$ values ('narrowed', 'route_removed', array['d0000000-0000-4000-8000-0000000001a2']::uuid[], '[{"en": "R2"}]'::jsonb) $$,
  'routes follow (101 + R2) at Sannomiya: R2 is removed and the rider is told'
);
select results_eq(
  $$ select route_id from public.subscription_route sr join public.subscription s on s.id = sr.subscription_id
      where s.stop_id = 'd0000000-0000-4000-8000-000000000203' $$,
  $$ values ('d0000000-0000-4000-8000-000000000101'::uuid) $$,
  '... route 101 stays'
);
select ok(
  exists (select 1 from public.follow_notice where device_id = 'f9000000-0000-4000-8000-00000000000b'
            and scope = 'stop' and reason = 'routes_gone' and stop_id = 'd0000000-0000-4000-8000-000000000203')
  and not exists (select 1 from public.subscription where device_id = 'f9000000-0000-4000-8000-00000000000b'
            and scope = 'stop' and stop_id = 'd0000000-0000-4000-8000-000000000203'),
  'riderB''s stop follow at Sannomiya ends: routes still stop there, but none riderB can see (told)'
);

-- None of the chosen routes serves the stop any more: R2 is deleted.
delete from public.route where id = 'd0000000-0000-4000-8000-0000000001a2';
set constraints all immediate;
set constraints all deferred;
select results_eq(
  $$ select kind::text, reason::text, route_ids, route_names, stop_name ->> 'en', nearby_stop_id from public.follow_notice
      where device_id = 'f9000000-0000-4000-8000-00000000000b' and stop_id = 'd0000000-0000-4000-8000-000000000205' $$,
  $$ values ('ended', 'routes_gone', array['d0000000-0000-4000-8000-0000000001a2']::uuid[], '[{"en": "R2"}]'::jsonb, 'School', null::uuid) $$,
  'riderB''s follow of School on R2 ends when R2 is deleted, and riderB is told'
);

-- The stop is removed: every follow of it ends (with the stop's name). A
-- new stop 180 m away on route 101 is offered to riderA (member), not to
-- riderB (no route it sees stops there).
insert into public.stop (id, operator_id, name, location) values
  ('d0000000-0000-4000-8000-0000000002a1', 'd0000000-0000-4000-8000-000000000001', '{"en": "Sannomiya East"}',
   'SRID=4326;POINT(135.1975 34.6950)');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000302', 7, 'd0000000-0000-4000-8000-0000000002a1', 1800, 1800);
delete from public.pattern_stop where stop_id = 'd0000000-0000-4000-8000-000000000203';
delete from public.stop where id = 'd0000000-0000-4000-8000-000000000203';
set constraints all immediate;
set constraints all deferred;
select set_eq(
  $$ select device_id, kind::text, reason::text, scope::text, stop_name ->> 'en' as stop, nearby_stop_id, nearby_stop_name ->> 'en' as nearby
       from public.follow_notice
      where stop_id = 'd0000000-0000-4000-8000-000000000203' and reason = 'stop_removed' $$,
  $$ values ('f9000000-0000-4000-8000-00000000000a'::uuid, 'ended', 'stop_removed', 'stop', 'Sannomiya',
             'd0000000-0000-4000-8000-0000000002a1'::uuid, 'Sannomiya East'),
            ('f9000000-0000-4000-8000-00000000000a'::uuid, 'ended', 'stop_removed', 'routes', 'Sannomiya',
             'd0000000-0000-4000-8000-0000000002a1'::uuid, 'Sannomiya East') $$,
  'deleting a stop ends its follows; the rider is told, with a nearby stop on a route it sees'
);
select ok(
  not exists (select 1 from public.subscription where stop_id = 'd0000000-0000-4000-8000-000000000203'),
  '... and the follows are gone'
);

-- The trip is deleted: a trip follow ends.
insert into public.subscription (operator_id, device_id, scope, stop_id, trip_id)
values ('d0000000-0000-4000-8000-000000000001', 'f9000000-0000-4000-8000-00000000000a', 'trip',
        'd0000000-0000-4000-8000-000000000205', 'd0000000-0000-4000-8000-000000000802');
delete from public.trip where id = 'd0000000-0000-4000-8000-000000000802';
select ok(
  exists (select 1 from public.follow_notice where reason = 'trip_removed' and trip_id = 'd0000000-0000-4000-8000-000000000802'
            and trip_start_time = 29400 and trip_stop_time = 29400 + 1560 and nearby_stop_id is null)
  and not exists (select 1 from public.subscription where trip_id = 'd0000000-0000-4000-8000-000000000802'),
  'deleting the trip ends its follow, and the rider is told (08:10 trip, at School 08:36)'
);

-- =============================================================================
-- Access lost
-- =============================================================================
insert into public.subscription (operator_id, device_id, scope, stop_id, trip_id)
values ('d0000000-0000-4000-8000-000000000001', 'f9000000-0000-4000-8000-00000000000a', 'trip',
        'd0000000-0000-4000-8000-000000000205', 'd0000000-0000-4000-8000-000000000801');
insert into public.subscription (operator_id, device_id, scope, stop_id)
values ('d0000000-0000-4000-8000-000000000001', 'f9000000-0000-4000-8000-00000000000a', 'stop',
        'd0000000-0000-4000-8000-000000000205');
update public.membership set revoked_at = now() where device_id = 'f9000000-0000-4000-8000-00000000000a';
select set_eq(
  $$ select scope::text, reason::text from public.follow_notice
      where device_id = 'f9000000-0000-4000-8000-00000000000a' and reason = 'no_access' $$,
  $$ values ('trip', 'no_access'), ('routes', 'no_access'), ('stop', 'no_access') $$,
  'a revoked membership ends trip, routes and stop follows the device can no longer see, and the rider is told'
);
select is(
  (select array_agg(scope::text) from public.subscription where device_id = 'f9000000-0000-4000-8000-00000000000a'),
  null::text[],
  '... no follow of riderA is left (the stop follow went with the stop)'
);

update public.membership set revoked_at = null where device_id = 'f9000000-0000-4000-8000-00000000000a';

-- The followed trip moves to a route the device cannot see (R3): the follow
-- ends (no_access) at commit.
insert into public.subscription (id, operator_id, device_id, scope, stop_id, trip_id)
values ('f9100000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000001', 'f9000000-0000-4000-8000-00000000000a',
        'trip', 'd0000000-0000-4000-8000-000000000205', 'd0000000-0000-4000-8000-000000000801');
update public.trip_pattern set route_id = 'd0000000-0000-4000-8000-0000000001a3'
 where id = 'd0000000-0000-4000-8000-000000000303';
set constraints all immediate;
set constraints all deferred;
select ok(
  exists (select 1 from public.follow_notice where subscription_id = 'f9100000-0000-4000-8000-000000000002' and reason = 'no_access')
  and not exists (select 1 from public.subscription where id = 'f9100000-0000-4000-8000-000000000002'),
  'a trip moved to a route the device cannot see ends the follow, and the rider is told'
);

-- A change the rider makes themself leaves no notice.
insert into public.subscription (id, operator_id, device_id, scope, stop_id)
values ('f9100000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', 'f9000000-0000-4000-8000-00000000000a', 'routes',
        'd0000000-0000-4000-8000-000000000201');
insert into public.subscription_route (operator_id, subscription_id, route_id)
values ('d0000000-0000-4000-8000-000000000001', 'f9100000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000101');
-- (As the rider: auth.uid() is riderA; leaving runs with the app's rights.)
select set_config('request.jwt.claims', '{"sub": "f9000000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);
delete from public.membership where device_id = 'f9000000-0000-4000-8000-00000000000a';
select set_config('request.jwt.claims', '', true);
select ok(
  not exists (select 1 from public.subscription where id = 'f9100000-0000-4000-8000-000000000001')
  and not exists (select 1 from public.follow_notice where subscription_id = 'f9100000-0000-4000-8000-000000000001'),
  'leaving the audience ends the follow without a notice (the rider did it)'
);

-- =============================================================================
-- Notices: the rider reads and marks them; retention
-- =============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9000000-0000-4000-8000-00000000000b", "role": "authenticated", "is_anonymous": true}', true);
select is((select count(*) from public.follow_notice), 2::bigint, 'riderB reads its own two notices only');
select lives_ok($$ update public.follow_notice set read_at = now() $$, 'riderB marks its notices read');
select throws_ok(
  $$ update public.follow_notice set reason = 'no_access' $$,
  '42501', null, 'riderB cannot change what a notice says'
);
select throws_ok(
  $$ insert into public.follow_notice (device_id, operator_id, subscription_id, kind, reason, scope, stop_id)
     values ('f9000000-0000-4000-8000-00000000000b', 'd0000000-0000-4000-8000-000000000001', gen_random_uuid(),
             'ended', 'no_access', 'stop', gen_random_uuid()) $$,
  '42501', null, 'riders cannot write notices'
);
reset role;

-- Once follows go after their day; old notices after 30 days; an inactive
-- device goes with its follows (no notice, no error).
insert into public.subscription (operator_id, device_id, stop_id, schedule, on_date) values
  ('d0000000-0000-4000-8000-000000000001', 'f9000000-0000-4000-8000-00000000000b', 'd0000000-0000-4000-8000-000000000205',
   'once', (now() at time zone 'Asia/Tokyo')::date - 3),
  ('d0000000-0000-4000-8000-000000000001', 'f9000000-0000-4000-8000-00000000000b', 'd0000000-0000-4000-8000-000000000205',
   'once', (now() at time zone 'Asia/Tokyo')::date - 1);
select is(private.purge_past_once_follows(), 1, 'a once follow is deleted two days after its service date');
update public.follow_notice set created_at = now() - interval '31 days' where device_id = 'f9000000-0000-4000-8000-00000000000b';
insert into public.subscription (operator_id, device_id, scope, stop_id, trip_id) values
  ('d0000000-0000-4000-8000-000000000001', 'f9000000-0000-4000-8000-00000000000b', 'trip',
   'd0000000-0000-4000-8000-000000000205', 'd0000000-0000-4000-8000-000000000801');
update public.device set last_seen_at = now() - interval '91 days' where id = 'f9000000-0000-4000-8000-00000000000b';
select lives_ok($$ select private.purge_expired_data() $$, 'the retention job runs');
select ok(
  not exists (select 1 from public.follow_notice where device_id = 'f9000000-0000-4000-8000-00000000000b')
  and not exists (select 1 from public.device where id = 'f9000000-0000-4000-8000-00000000000b'),
  'old notices and the inactive device with its follows are gone'
);

select * from finish();
rollback;
