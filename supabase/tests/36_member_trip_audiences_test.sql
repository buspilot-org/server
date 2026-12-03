-- Riders see which of their own audiences a live trip belongs to (server#127,
-- 20261222100000_member_trip_audiences.sql), and nothing about other audiences.
-- Uses the demo operator from seed.sql (audience 601).
begin;
create extension if not exists pgtap with schema extensions;
select plan(10);

-- Teams U-10 (6b1) and U-12 (6b2). Trip c101 is for both teams, trip c102 for
-- U-12 only.
insert into public.audience (id, operator_id, name) values
  ('d0000000-0000-4000-8000-0000000006b1', 'd0000000-0000-4000-8000-000000000001', '{"en": "U-10"}'),
  ('d0000000-0000-4000-8000-0000000006b2', 'd0000000-0000-4000-8000-000000000001', '{"en": "U-12"}');
insert into public.trip_instance (id, operator_id, service_date, kind, status, title) values
  ('d0000000-0000-4000-8000-00000000c101', 'd0000000-0000-4000-8000-000000000001', current_date, 'live', 'planned', '{"en": "Both"}'),
  ('d0000000-0000-4000-8000-00000000c102', 'd0000000-0000-4000-8000-000000000001', current_date, 'live', 'planned', '{"en": "U-12"}');
insert into public.trip_instance_audience (operator_id, trip_instance_id, audience_id) values
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c101', 'd0000000-0000-4000-8000-0000000006b1'),
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c101', 'd0000000-0000-4000-8000-0000000006b2'),
  ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c102', 'd0000000-0000-4000-8000-0000000006b2');

-- riderA: U-10. riderB: revoked from U-10. riderC: no team.
insert into auth.users (id, is_anonymous) values
  ('f9200000-0000-4000-8000-00000000000a', true),
  ('f9200000-0000-4000-8000-00000000000b', true),
  ('f9200000-0000-4000-8000-00000000000c', true);
insert into public.device (id) values
  ('f9200000-0000-4000-8000-00000000000a'),
  ('f9200000-0000-4000-8000-00000000000b'),
  ('f9200000-0000-4000-8000-00000000000c');
insert into public.membership (operator_id, device_id, audience_id, revoked_at) values
  ('d0000000-0000-4000-8000-000000000001', 'f9200000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-0000000006b1', null),
  ('d0000000-0000-4000-8000-000000000001', 'f9200000-0000-4000-8000-00000000000b', 'd0000000-0000-4000-8000-0000000006b1', now());

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9200000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);
select results_eq(
  $$ select trip_instance_id, audience_id from public.trip_instance_audience order by 1, 2 $$,
  $$ values ('d0000000-0000-4000-8000-00000000c101'::uuid, 'd0000000-0000-4000-8000-0000000006b1'::uuid) $$,
  'a member reads only their own team''s row, not U-12''s on the same trip'
);
select is((select count(*) from public.trip_instance where id = 'd0000000-0000-4000-8000-00000000c102'), 0::bigint,
  'and does not see U-12''s trip');
select results_eq(
  $$ select ti.id, tia.audience_id from public.trip_instance ti
       join public.trip_instance_audience tia on tia.trip_instance_id = ti.id $$,
  $$ values ('d0000000-0000-4000-8000-00000000c101'::uuid, 'd0000000-0000-4000-8000-0000000006b1'::uuid) $$,
  'the trip with its audience, as the rider app reads it'
);
select throws_ok(
  $$ insert into public.trip_instance_audience (operator_id, trip_instance_id, audience_id)
     values ('d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000c102', 'd0000000-0000-4000-8000-0000000006b1') $$,
  '42501', null, 'a member cannot add their team to a trip'
);
delete from public.trip_instance_audience;
update public.trip_instance_audience set can_see_map = not can_see_map;
reset role;
select is((select count(*) from public.trip_instance_audience), 3::bigint, '... nor remove a row');
select is((select count(*) from public.trip_instance_audience where can_see_map), 0::bigint, '... nor change one');

set local role anon;
select set_config('request.jwt.claims', '', true);
select is((select count(*) from public.trip_instance_audience), 0::bigint, 'anonymous visitors read nothing');
reset role;

-- A trip hidden again (visible_until past): no row, although still a member.
update public.trip_instance set visible_until = now() - interval '1 minute'
 where id = 'd0000000-0000-4000-8000-00000000c101';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9200000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);
select is((select count(*) from public.trip_instance_audience), 0::bigint, 'no row for a trip the rider can no longer see');
reset role;
update public.trip_instance set visible_until = null where id = 'd0000000-0000-4000-8000-00000000c101';

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9200000-0000-4000-8000-00000000000b", "role": "authenticated", "is_anonymous": true}', true);
select is((select count(*) from public.trip_instance_audience), 0::bigint, 'a revoked member reads nothing');

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9200000-0000-4000-8000-00000000000c", "role": "authenticated", "is_anonymous": true}', true);
select is((select count(*) from public.trip_instance_audience), 0::bigint, 'a rider without a team reads nothing');

select * from finish();
rollback;
