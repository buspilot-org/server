-- A support account is never a rider of an operator it helps
-- (20270306091000_support_not_a_rider.sql).
--
-- Operator X (nothing public): owner a1, editor a2, route R with stop S, audience G on R
-- with a map. f1: support. f2: support and an editor of X. c1: a rider.
begin;
create extension if not exists pgtap with schema extensions;
select plan(29);

create function pg_temp.i(p text) returns uuid language sql immutable as $$ select ('e9200000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.as_user(p text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.i(p), 'role', 'authenticated')::text, true);
  set local role authenticated;
end $$;

insert into auth.users (id) select pg_temp.i(k) from unnest(array['a1', 'a2', 'f1', 'f2', 'c1']) k;
insert into private.support_agent (user_id) values (pg_temp.i('f1')), (pg_temp.i('f2'));
insert into public.operator (id, slug, name, timezone, default_visibility) values
  (pg_temp.i('01'), 'support-rider-x', '{"en": "X"}', 'Asia/Tokyo', 'invited_map');
insert into public.staff_role (operator_id, user_id, role) values
  (pg_temp.i('01'), pg_temp.i('a1'), 'owner'), (pg_temp.i('01'), pg_temp.i('a2'), 'editor'), (pg_temp.i('01'), pg_temp.i('f2'), 'editor');
insert into public.route (id, operator_id, name) values (pg_temp.i('21'), pg_temp.i('01'), '{"en": "R"}');
insert into public.stop (id, operator_id, name, location) values
  (pg_temp.i('31'), pg_temp.i('01'), '{"en": "S"}', 'SRID=4326;POINT(135.2 34.7)'),
  (pg_temp.i('32'), pg_temp.i('01'), '{"en": "T"}', 'SRID=4326;POINT(135.3 34.7)');
insert into public.trip_pattern (id, operator_id, route_id, name) values (pg_temp.i('41'), pg_temp.i('01'), pg_temp.i('21'), 'P');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  (pg_temp.i('01'), pg_temp.i('41'), 1, pg_temp.i('31'), 0, 0), (pg_temp.i('01'), pg_temp.i('41'), 2, pg_temp.i('32'), 600, 600);
insert into public.audience (id, operator_id, name) values (pg_temp.i('71'), pg_temp.i('01'), '{"en": "G"}');
insert into public.audience_route (operator_id, audience_id, route_id, can_see_map) values (pg_temp.i('01'), pg_temp.i('71'), pg_temp.i('21'), true);
insert into public.device (id) select pg_temp.i(k) from unnest(array['f1', 'f2', 'c1']) k;
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  (pg_temp.i('51'), pg_temp.i('01'), 'all', 127, '2026-01-01', '2040-12-31');
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time) values
  (pg_temp.i('61'), pg_temp.i('01'), pg_temp.i('41'), pg_temp.i('51'), 9 * 3600);
create temporary table t_code (k text, code text);
grant all on t_code to authenticated;

select pg_temp.as_user('a1');
select public.grant_support_access(pg_temp.i('01'), 7);

-- While the access is open.
select pg_temp.as_user('f1');
insert into t_code select 'f', code from public.create_invite_code(pg_temp.i('71'));
select is((select count(*) from t_code), 1::bigint, 'support makes an invite code, like an editor');
select throws_ok($$ select public.redeem_invite_code((select code from t_code)) $$,
  '42501', 'Buspilot support cannot join or follow as a rider', 'but does not join with it');
select throws_ok($$ select public.follow_stop(pg_temp.i('31')) $$,
  '42501', 'Buspilot support cannot join or follow as a rider', 'follows no stop');
select throws_ok($$ select public.follow_stop(pg_temp.i('31'), 'routes', array[pg_temp.i('21')]) $$,
  '42501', 'Buspilot support cannot join or follow as a rider', 'and no route');
select throws_ok($$ insert into public.subscription (operator_id, device_id, stop_id) values (pg_temp.i('01'), pg_temp.i('f1'), pg_temp.i('31')) $$,
  '42501', 'Buspilot support cannot join or follow as a rider', 'also not through the Data API');

select throws_ok($$ insert into public.subscription (operator_id, device_id, scope, stop_id, trip_id)
    values (pg_temp.i('01'), pg_temp.i('f1'), 'trip', pg_temp.i('31'), pg_temp.i('61')) $$,
  '42501', 'Buspilot support cannot join or follow as a rider', 'nor a trip');

-- A rider joins and follows as before.
select pg_temp.as_user('c1');
select is((select status from public.redeem_invite_code((select code from t_code))), 'joined', 'a rider joins with the code');
select lives_ok($$ select public.follow_stop(pg_temp.i('31'), 'routes', array[pg_temp.i('21')]) $$, 'and follows');

-- An editor's change to a membership.
select pg_temp.as_user('f1');
select throws_ok($$ update public.membership set device_id = pg_temp.i('f1') where device_id = pg_temp.i('c1') $$,
  '42501', 'Buspilot support cannot join or follow as a rider', 'support does not take over a membership');
select pg_temp.as_user('a1');
select throws_ok($$ update public.membership set device_id = pg_temp.i('f1') where device_id = pg_temp.i('c1') $$,
  '42501', 'Buspilot support cannot join or follow as a rider', 'nor is it given one');
select lives_ok($$ update public.membership set revoked_at = now() where device_id = pg_temp.i('c1') $$, 'an owner revokes a rider''s');
select lives_ok($$ update public.membership set revoked_at = null where device_id = pg_temp.i('c1') $$, 'and gives it back');

-- Somebody of support who is on the staff.
select pg_temp.as_user('f2');
select is((select status from public.redeem_invite_code((select code from t_code))), 'joined', 'a support account on the staff joins');
select lives_ok($$ select public.follow_stop(pg_temp.i('31')) $$, 'and follows');

-- After the access.
select pg_temp.as_user('a1');
select is(public.end_support_access(pg_temp.i('01')), 1, 'the owner ends the access');
select pg_temp.as_user('f1');
select throws_ok($$ select public.redeem_invite_code((select code from t_code)) $$,
  '42501', 'Buspilot support cannot join or follow as a rider', 'support does not join later with the code either');
select is((select count(*) from public.route where operator_id = pg_temp.i('01')), 0::bigint, 'it sees no route');
select is((select count(*) from public.stop where operator_id = pg_temp.i('01')), 0::bigint, 'and no stop');
select throws_ok($$ select public.follow_stop(pg_temp.i('31')) $$, 'P0002', null, 'and follows none');

-- Public routes: like everybody else, while no access is open.
reset role;
update public.route set visibility = 'public' where id = pg_temp.i('21');
select pg_temp.as_user('f1');
select lives_ok($$ select public.follow_stop(pg_temp.i('31'), 'routes', array[pg_temp.i('21')]) $$, 'a public route it follows like anybody');
reset role;
insert into public.support_access (operator_id, valid_until) values (pg_temp.i('01'), now() + interval '7 days');
select pg_temp.as_user('f1');
select throws_ok($$ insert into public.subscription_route (operator_id, subscription_id, route_id)
    select operator_id, id, pg_temp.i('21') from public.subscription where device_id = pg_temp.i('f1') $$,
  '42501', 'Buspilot support cannot join or follow as a rider', 'but adds no route to a follow while the access is open');

-- Memberships end with the staff role, and when an account joins the list.
reset role;
select set_config('request.jwt.claims', '', true);
update public.route set visibility = null where id = pg_temp.i('21');
insert into public.device (id) values (pg_temp.i('a1'));
insert into public.subscription (operator_id, device_id, stop_id) values (pg_temp.i('01'), pg_temp.i('a1'), pg_temp.i('31'));
delete from public.staff_role where user_id = pg_temp.i('a2');
select is((select count(*) from public.membership where device_id = pg_temp.i('f2')), 1::bigint, 'somebody else leaving the staff changes nothing');
select is((select count(*) from public.subscription where device_id = pg_temp.i('a1')), 1::bigint, 'nor for what an owner follows without a membership');
delete from public.staff_role where user_id = pg_temp.i('f2');
select is((select count(*) from public.membership where device_id = pg_temp.i('f2')), 0::bigint, 'a support account that leaves the staff is no member any more');
select is((select count(*) from public.membership where device_id = pg_temp.i('c1')), 1::bigint, 'the rider still is');
insert into private.support_agent (user_id) values (pg_temp.i('c1'));
select is((select count(*) from public.membership where device_id = pg_temp.i('c1')), 0::bigint, 'until the account joins the support list');

-- A revoked membership from before is not given back.
delete from private.support_agent where user_id = pg_temp.i('c1');
insert into public.membership (operator_id, device_id, audience_id, revoked_at) values (pg_temp.i('01'), pg_temp.i('c1'), pg_temp.i('71'), now());
select lives_ok($$ insert into private.support_agent (user_id) values (pg_temp.i('c1')) $$, 'back on the list');
delete from private.support_agent where user_id = pg_temp.i('c1');
insert into public.membership (operator_id, device_id, audience_id) values (pg_temp.i('01'), pg_temp.i('c1'), pg_temp.i('71'));
update private.support_agent set user_id = pg_temp.i('c1') where user_id = pg_temp.i('f2');
select is((select count(*) from public.membership where device_id = pg_temp.i('c1') and revoked_at is null), 0::bigint, 'also when an entry of the list changes to it');
insert into public.membership (operator_id, device_id, audience_id, revoked_at) values (pg_temp.i('01'), pg_temp.i('c1'), pg_temp.i('71'), now());
select throws_ok($$ update public.membership set revoked_at = null where device_id = pg_temp.i('c1') $$,
  '42501', 'Buspilot support cannot join or follow as a rider', 'a revoked membership is not given back');

reset role;
select * from finish();
rollback;
