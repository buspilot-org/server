-- Follow every live trip of an audience at a stop (server#122,
-- 20261221100100_audience_follows.sql): who may follow, seeing the stop
-- between trips, and how the follow ends.
-- Uses the demo operator from seed.sql (stop 203 on route 101, audience 601).
begin;
create extension if not exists pgtap with schema extensions;
select plan(30);

-- A club: teams U-10 (6a1) and U-12 (6a2). The away ground (2a1) is on no
-- route; a live trip of U-10 today stops there.
insert into public.stop (id, operator_id, slug, name, location) values
  ('d0000000-0000-4000-8000-0000000002a1', 'd0000000-0000-4000-8000-000000000001', 'away-ground', '{"en": "Away ground"}',
   'SRID=4326;POINT(135.0 34.8)');
insert into public.audience (id, operator_id, name) values
  ('d0000000-0000-4000-8000-0000000006a1', 'd0000000-0000-4000-8000-000000000001', '{"en": "U-10", "ja": "U-10"}'),
  ('d0000000-0000-4000-8000-0000000006a2', 'd0000000-0000-4000-8000-000000000001', '{"en": "U-12", "ja": "U-12"}');
insert into public.trip_instance (id, operator_id, service_date, kind, status, title) values
  ('d0000000-0000-4000-8000-00000000c001', 'd0000000-0000-4000-8000-000000000001', current_date, 'live', 'planned',
   '{"en": "Away game"}');
insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id) values
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c001', 1, 'd0000000-0000-4000-8000-000000000203'),
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c001', 2, 'd0000000-0000-4000-8000-0000000002a1');
insert into public.trip_instance_audience (operator_id, trip_instance_id, audience_id) values
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c001', 'd0000000-0000-4000-8000-0000000006a1');

-- riderA and riderC: U-10 (riderA also sees route 101 through audience
-- 601). riderB: U-12.
insert into auth.users (id, is_anonymous) values
  ('f9100000-0000-4000-8000-00000000000a', true),
  ('f9100000-0000-4000-8000-00000000000b', true),
  ('f9100000-0000-4000-8000-00000000000c', true);
insert into public.device (id) values
  ('f9100000-0000-4000-8000-00000000000a'),
  ('f9100000-0000-4000-8000-00000000000b'),
  ('f9100000-0000-4000-8000-00000000000c');
insert into public.membership (operator_id, device_id, audience_id) values
  ('d0000000-0000-4000-8000-000000000001', 'f9100000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-0000000006a1'),
  ('d0000000-0000-4000-8000-000000000001', 'f9100000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-000000000601'),
  ('d0000000-0000-4000-8000-000000000001', 'f9100000-0000-4000-8000-00000000000b', 'd0000000-0000-4000-8000-0000000006a2'),
  ('d0000000-0000-4000-8000-000000000001', 'f9100000-0000-4000-8000-00000000000c', 'd0000000-0000-4000-8000-0000000006a1');

select throws_ok(
  $$ insert into public.subscription (operator_id, device_id, scope, stop_id)
     values ('d0000000-0000-4000-8000-000000000001', 'f9100000-0000-4000-8000-00000000000a', 'audience',
             'd0000000-0000-4000-8000-0000000002a1') $$,
  '23514', null, 'scope audience needs an audience'
);

-- =============================================================================
-- Who may follow (riderA)
-- =============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9100000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);

select is(private.stop_access('d0000000-0000-4000-8000-0000000002a1'), 1::smallint,
  'riderA sees the away ground through today''s trip (arrival times)');
select lives_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-0000000002a1', 'audience',
       p_audience_id => 'd0000000-0000-4000-8000-0000000006a1', p_schedule => 'weekdays', p_weekdays => 32::smallint) $$,
  'riderA follows U-10''s trips at the away ground, on Saturdays'
);
select lives_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000203', 'audience',
       p_audience_id => 'd0000000-0000-4000-8000-0000000006a1') $$,
  'riderA follows U-10''s trips at Sannomiya (a route stop the trip also uses)'
);
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-0000000002a1', 'audience',
       p_audience_id => 'd0000000-0000-4000-8000-0000000006a2') $$,
  '42501', null, 'not for an audience riderA is not a member of'
);
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000204', 'audience',
       p_audience_id => 'd0000000-0000-4000-8000-0000000006a1') $$,
  '42501', null, 'not at a stop no trip of the audience has planned (Motomachi, on route 101)'
);
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-0000000002a1', 'audience') $$,
  '22023', null, 'scope audience needs an audience id'
);
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000203', p_audience_id => 'd0000000-0000-4000-8000-0000000006a1') $$,
  '22023', null, 'an audience id goes with scope audience only'
);
select throws_ok(
  $$ update public.subscription set audience_id = 'd0000000-0000-4000-8000-0000000006a2' where scope = 'audience' $$,
  '42501', null, 'the audience of a follow cannot be changed'
);
select is((select count(*) from public.subscription where scope = 'audience'), 2::bigint, 'riderA has two audience follows');

-- riderB (U-12) cannot follow U-10's trips.
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9100000-0000-4000-8000-00000000000b", "role": "authenticated", "is_anonymous": true}', true);
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-0000000002a1', 'audience',
       p_audience_id => 'd0000000-0000-4000-8000-0000000006a1') $$,
  '42501', null, 'riderB (U-12) cannot follow U-10''s trips'
);

-- riderC follows too (ended later by deleting the audience).
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9100000-0000-4000-8000-00000000000c", "role": "authenticated", "is_anonymous": true}', true);
select lives_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-0000000002a1', 'audience',
       p_audience_id => 'd0000000-0000-4000-8000-0000000006a1') $$,
  'riderC follows U-10''s trips at the away ground'
);

-- =============================================================================
-- Between trips: the trip ended three days ago
-- =============================================================================
reset role;
select set_config('request.jwt.claims', '', true);
update public.trip_instance
   set service_date = current_date - 3, status = 'completed', started_at = now() - interval '3 days 1 hour',
       ended_at = now() - interval '3 days'
 where id = 'd0000000-0000-4000-8000-00000000c001';
-- A U-10 member without a follow (riderD) does not see the stop any more.
insert into auth.users (id, is_anonymous) values ('f9100000-0000-4000-8000-00000000000d', true);
insert into public.device (id) values ('f9100000-0000-4000-8000-00000000000d');
insert into public.membership (operator_id, device_id, audience_id) values
  ('d0000000-0000-4000-8000-000000000001', 'f9100000-0000-4000-8000-00000000000d', 'd0000000-0000-4000-8000-0000000006a1');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9100000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);
select is(private.stop_access('d0000000-0000-4000-8000-0000000002a1'), 1::smallint,
  'riderA still sees the followed away ground between trips');
select ok(private.follows_stop('d0000000-0000-4000-8000-0000000002a1'),
  'and may read its location (follows_stop)');
select is((select count(*) from public.stop where id = 'd0000000-0000-4000-8000-0000000002a1'), 1::bigint,
  'the stop row is readable');

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9100000-0000-4000-8000-00000000000d", "role": "authenticated", "is_anonymous": true}', true);
select is(private.stop_access('d0000000-0000-4000-8000-0000000002a1'), 0::smallint,
  'a U-10 member without a follow does not see the away ground between trips');

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9100000-0000-4000-8000-00000000000b", "role": "authenticated", "is_anonymous": true}', true);
select is(private.stop_access('d0000000-0000-4000-8000-0000000002a1'), 0::smallint, 'nor does riderB (U-12)');

-- riderD (joined after the game) follows before the next trip is saved.
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9100000-0000-4000-8000-00000000000d", "role": "authenticated", "is_anonymous": true}', true);
select lives_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-0000000002a1', 'audience',
       p_audience_id => 'd0000000-0000-4000-8000-0000000006a1') $$,
  'a member may follow between trips (the audience''s trips planned the stop before)'
);
select is(private.stop_access('d0000000-0000-4000-8000-0000000002a1'), 1::smallint, 'and then sees the stop');

-- Staff take the stop off the audience's trips: the follows stay, the stop is hidden again.
reset role;
select set_config('request.jwt.claims', '', true);
delete from public.trip_instance_audience where trip_instance_id = 'd0000000-0000-4000-8000-00000000c001';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9100000-0000-4000-8000-00000000000d", "role": "authenticated", "is_anonymous": true}', true);
select is(private.stop_access('d0000000-0000-4000-8000-0000000002a1'), 0::smallint,
  'no trip of the audience plans the stop any more: hidden again');
select is((select count(*) from public.subscription), 1::bigint, 'the follow itself stays');
select throws_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-000000000203', 'audience',
       p_audience_id => 'd0000000-0000-4000-8000-0000000006a1') $$,
  '42501', null, 'no new follow where no trip of the audience is planned any more (Sannomiya)'
);

-- =============================================================================
-- Ending
-- =============================================================================
reset role;
select set_config('request.jwt.claims', '', true);

-- Staff revoke riderA's membership: both follows end, with a notice.
update public.membership set revoked_at = now()
 where device_id = 'f9100000-0000-4000-8000-00000000000a' and audience_id = 'd0000000-0000-4000-8000-0000000006a1';
select is_empty(
  $$ select 1 from public.subscription where device_id = 'f9100000-0000-4000-8000-00000000000a' $$,
  'revoking the membership ends riderA''s audience follows'
);
select results_eq(
  $$ select reason::text, scope::text, audience_id, audience_name->>'en' from public.follow_notice
      where device_id = 'f9100000-0000-4000-8000-00000000000a' order by stop_id $$,
  $$ values ('no_access', 'audience', 'd0000000-0000-4000-8000-0000000006a1'::uuid, 'U-10'),
            ('no_access', 'audience', 'd0000000-0000-4000-8000-0000000006a1'::uuid, 'U-10') $$,
  'riderA is told (no_access), with the audience and its name'
);

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9100000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);
select is(private.stop_access('d0000000-0000-4000-8000-0000000002a1'), 0::smallint,
  'riderA no longer sees the away ground');

-- A rider who leaves the audience themself is not told.
reset role;
insert into public.membership (operator_id, device_id, audience_id) values
  ('d0000000-0000-4000-8000-000000000001', 'f9100000-0000-4000-8000-00000000000b', 'd0000000-0000-4000-8000-0000000006a1');
insert into public.trip_instance (id, operator_id, service_date, kind, status) values
  ('d0000000-0000-4000-8000-00000000c002', 'd0000000-0000-4000-8000-000000000001', current_date, 'live', 'planned');
insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id) values
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c002', 1, 'd0000000-0000-4000-8000-0000000002a1');
insert into public.trip_instance_audience (operator_id, trip_instance_id, audience_id) values
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c002', 'd0000000-0000-4000-8000-0000000006a1');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9100000-0000-4000-8000-00000000000b", "role": "authenticated", "is_anonymous": true}', true);
select lives_ok(
  $$ select public.follow_stop('d0000000-0000-4000-8000-0000000002a1', 'audience',
       p_audience_id => 'd0000000-0000-4000-8000-0000000006a1') $$,
  'riderB joins U-10 and follows its trips at the away ground'
);
reset role;
-- As the rider (auth.uid() = the device): the write the rider app's leave makes.
select set_config('request.jwt.claims', '{"sub": "f9100000-0000-4000-8000-00000000000b", "role": "authenticated", "is_anonymous": true}', true);
update public.membership set revoked_at = now()
 where device_id = 'f9100000-0000-4000-8000-00000000000b' and audience_id = 'd0000000-0000-4000-8000-0000000006a1';
select is_empty(
  $$ select 1 from public.subscription where device_id = 'f9100000-0000-4000-8000-00000000000b' $$,
  'leaving the audience ends riderB''s follow'
);
select is_empty(
  $$ select 1 from public.follow_notice where device_id = 'f9100000-0000-4000-8000-00000000000b' $$,
  'without a notice (the rider did it)'
);

-- Staff delete the audience: riderC's follow ends with the audience's name.
select set_config('request.jwt.claims', '', true);
delete from public.audience where id = 'd0000000-0000-4000-8000-0000000006a1';
select results_eq(
  $$ select reason::text, audience_name->>'en' from public.follow_notice
      where device_id = 'f9100000-0000-4000-8000-00000000000c' $$,
  $$ values ('no_access', 'U-10') $$,
  'deleting the audience ends riderC''s follow, with its name'
);
select is_empty(
  $$ select 1 from public.subscription where scope = 'audience' $$,
  'no audience follow is left'
);

select * from finish();
rollback;
