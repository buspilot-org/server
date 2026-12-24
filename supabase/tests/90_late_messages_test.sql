-- The crew tells riders that their trip is late (server#426,
-- 20270304140000_late_messages.sql).
--
-- Operator X: owner O; driver A and assistant B on the open shift of bus B1;
-- driver C without a shift. Trips of today: T1 on B1 (route R, stops S1, S2),
-- T2 on B2, T3 a live trip on B1 without a route, for audience G.
-- Riders: f follows S1 (all days), w follows S1 on another weekday, m follows
-- S1 but muted, o follows S3 (another stop), r follows routes R at S2,
-- t follows trip T1, g is a member of G, n added the route and follows nothing.
begin;
create extension if not exists pgtap with schema extensions;
select plan(37);

create function pg_temp.u(p text) returns uuid language sql immutable as $$ select ('b9200000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.i(p text) returns uuid language sql immutable as $$ select ('a9200000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.as_user(p text, p_anon boolean default false) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(p), 'role', 'authenticated', 'is_anonymous', p_anon)::text, true);
  set local role authenticated;
end $$;
create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Tokyo')::date $$;

insert into auth.users (id, email, is_anonymous) select pg_temp.u(k), k || '-92@example.test', false from unnest(array['01', '0a', '0b', '0c']) k;
insert into public.operator (id, slug, name, timezone, default_visibility) values (pg_temp.i('01'), 'late-x', '{"en": "X"}', 'Asia/Tokyo', 'public');
insert into public.staff_role (operator_id, user_id, role) values
  (pg_temp.i('01'), pg_temp.u('01'), 'owner'), (pg_temp.i('01'), pg_temp.u('0a'), 'driver'),
  (pg_temp.i('01'), pg_temp.u('0b'), 'driver'), (pg_temp.i('01'), pg_temp.u('0c'), 'driver');
insert into public.vehicle (id, operator_id, name, sign_in_required) values
  (pg_temp.i('11'), pg_temp.i('01'), 'B1', true), (pg_temp.i('12'), pg_temp.i('01'), 'B2', true);
insert into public.route (id, operator_id, name) values (pg_temp.i('21'), pg_temp.i('01'), '{"ja": "東ルート", "en": "East"}');
insert into public.stop (id, operator_id, name, location)
select pg_temp.i('3' || n), pg_temp.i('01'), jsonb_build_object('en', 'S' || n), 'SRID=4326;POINT(135.2 34.7)' from generate_series(1, 3) n;
insert into public.trip_pattern (id, operator_id, route_id, name) values (pg_temp.i('41'), pg_temp.i('01'), pg_temp.i('21'), 'P');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  (pg_temp.i('01'), pg_temp.i('41'), 1, pg_temp.i('31'), 0, 0), (pg_temp.i('01'), pg_temp.i('41'), 2, pg_temp.i('32'), 600, 600);
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  (pg_temp.i('51'), pg_temp.i('01'), 'all', 127, '2026-01-01', '2040-12-31');
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time, vehicle_id) values
  (pg_temp.i('61'), pg_temp.i('01'), pg_temp.i('41'), pg_temp.i('51'), 9 * 3600, pg_temp.i('11')),
  (pg_temp.i('62'), pg_temp.i('01'), pg_temp.i('41'), pg_temp.i('51'), 10 * 3600, pg_temp.i('12'));
insert into public.audience (id, operator_id, name) values (pg_temp.i('71'), pg_temp.i('01'), '{"en": "G"}');
insert into public.trip_instance (id, operator_id, service_date, kind, trip_id, vehicle_id, status, title) values
  (pg_temp.i('81'), pg_temp.i('01'), pg_temp.today(), 'scheduled', pg_temp.i('61'), null, 'active', null),
  (pg_temp.i('82'), pg_temp.i('01'), pg_temp.today(), 'scheduled', pg_temp.i('62'), null, 'active', null),
  (pg_temp.i('83'), pg_temp.i('01'), pg_temp.today(), 'live', null, pg_temp.i('11'), 'planned', '{"ja": "遠足"}'),
  (pg_temp.i('84'), pg_temp.i('01'), pg_temp.today() + 3, 'scheduled', pg_temp.i('61'), null, 'planned', null);
insert into public.trip_instance_audience (operator_id, trip_instance_id, audience_id) values (pg_temp.i('01'), pg_temp.i('83'), pg_temp.i('71'));
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_by) values (pg_temp.i('91'), pg_temp.i('01'), pg_temp.i('11'), 'B1', pg_temp.u('0a'));
insert into public.shift_crew (operator_id, shift_id, user_id, role) values
  (pg_temp.i('01'), pg_temp.i('91'), pg_temp.u('0a'), 'driver'), (pg_temp.i('01'), pg_temp.i('91'), pg_temp.u('0b'), 'assistant');

create temporary table t_dev (k text, id uuid);
insert into t_dev select k, pg_temp.u('f' || n) from unnest(array['f', 'w', 'm', 'o', 'r', 't', 'g', 'n']) with ordinality x (k, n);
insert into auth.users (id, is_anonymous) select id, true from t_dev;
insert into public.device (id, push_token, language) select id, 'late-' || k, 'ja' from t_dev;
insert into public.subscription (operator_id, device_id, stop_id, scope, schedule, weekdays, muted_until, trip_id)
select pg_temp.i('01'), d.id, pg_temp.i(v.stop), v.scope::public.follow_scope, v.schedule::public.follow_schedule, v.days, v.muted, v.trip
  from (values
    ('f', '31', 'stop', 'service_days', null::smallint, null::timestamptz, null::uuid),
    ('w', '31', 'stop', 'weekdays', (127 - (1 << (extract(isodow from pg_temp.today())::int - 1)))::smallint, null, null),
    ('m', '31', 'stop', 'service_days', null, now() + interval '1 hour', null),
    ('o', '33', 'stop', 'service_days', null, null, null),
    ('r', '32', 'routes', 'service_days', null, null, null),
    ('t', '32', 'trip', 'service_days', null, null, pg_temp.i('61'))
  ) v (k, stop, scope, schedule, days, muted, trip) join t_dev d on d.k = v.k;
insert into public.subscription_route (operator_id, subscription_id, route_id)
select operator_id, id, pg_temp.i('21') from public.subscription where scope = 'routes' and operator_id = pg_temp.i('01');
insert into public.membership (operator_id, device_id, audience_id) select pg_temp.i('01'), id, pg_temp.i('71') from t_dev where k = 'g';
insert into public.public_route_member (device_id, operator_id, route_id) select id, pg_temp.i('01'), pg_temp.i('21') from t_dev where k = 'n';

-- ---------------------------------------------------------------- who may send
select pg_temp.as_user('0c');
select throws_ok($$ select public.send_late_message(pg_temp.i('a1'), pg_temp.i('81'), 10, 'traffic') $$, '42501', null, 'a driver without the shift cannot');
select pg_temp.as_user('01');
select throws_ok($$ select public.send_late_message(pg_temp.i('a1'), pg_temp.i('81'), 10, 'traffic') $$, '42501', null, 'nor the owner: the office writes news');
select pg_temp.as_user('0a');
select throws_ok($$ select public.send_late_message(pg_temp.i('a1'), pg_temp.i('82'), 10, 'traffic') $$, '42501', null, 'not for a trip on another bus');
select throws_ok($$ select public.send_late_message(pg_temp.i('a1'), pg_temp.i('84'), 10, 'traffic') $$, '42501', null, 'not for a trip in three days');
select throws_ok($$ select public.send_late_message(pg_temp.i('a1'), pg_temp.i('81'), 0, 'traffic') $$, '22023', null, 'at least a minute');
select throws_ok($$ select public.send_late_message(pg_temp.i('a1'), pg_temp.i('81'), 10, null) $$, '22023', null, 'a reason is needed');

-- ---------------------------------------------------------------- sending
create temporary table t_sent as select public.send_late_message(pg_temp.i('a1'), pg_temp.i('81'), 10, 'traffic') as r;
select is((select r ->> 'status' from t_sent), 'sent', 'the driver sends one');
select is((select (r ->> 'goes_out_at')::timestamptz from t_sent), now() + interval '20 seconds', 'it goes out 20 seconds later');
select is((select r -> 'title' from t_sent), '{"ja": "東ルート：約10分遅れ", "en": "East: about 10 minutes late"}'::jsonb, 'title in both languages, with the route');
select is((select r -> 'body' ->> 'ja' from t_sent), '道路の混雑のため、バスは約10分遅れています。ご迷惑をおかけします。', 'the reason in the text');
select is(public.send_late_message(pg_temp.i('a1'), pg_temp.i('81'), 10, 'traffic') ->> 'status', 'already_sent', 'sent again: the same one');
reset role;
select is((select count(*) from private.claim_post_pushes() c where c.post_id = pg_temp.i('a1'))::int, 0, 'not pushed during the 20 seconds');
select pg_temp.as_user('f1', true);
select is((select count(*) from public.post)::int, 0, '… nor shown');

-- ---------------------------------------------------------------- undo
select pg_temp.as_user('0c');
select throws_ok($$ select public.withdraw_late_message(pg_temp.i('a1')) $$, '42501', null, 'another driver cannot take it back');
select pg_temp.as_user('0a');
select is(public.withdraw_late_message(pg_temp.i('a1')) ->> 'status', 'not_sent', 'undone in time');
select is((select count(*) from public.post where id = pg_temp.i('a1'))::int, 0, '… it is gone');

-- ---------------------------------------------------------------- out
select pg_temp.as_user('0b');
select is(public.send_late_message(pg_temp.i('a2'), pg_temp.i('81'), 15, 'other') ->> 'status', 'sent', 'the assistant sends one');
reset role;
update public.post set published_at = now() - interval '1 minute' where id = pg_temp.i('a2');
select is((select recipients from private.claim_post_pushes() c where c.post_id = pg_temp.i('a2')), 3, 'pushed to three');
select is((select string_agg(d.k, '' order by d.k) from public.post_delivery pd join t_dev d on d.id = pd.device_id where pd.post_id = pg_temp.i('a2')),
  'frt', 'those that follow the trip today: by stop, by route, by trip; not on another weekday, muted, at another stop, or following nothing');
select pg_temp.as_user('f8', true);
select is((select title ->> 'en' from public.post), 'East: about 15 minutes late', 'shown to a rider of the route who follows nothing');

-- A second one replaces the first when it goes out; undone, the first stays.
select pg_temp.as_user('0a');
select public.send_late_message(pg_temp.i('a3'), pg_temp.i('81'), 30, 'weather');
select is((select expires_at from public.post where id = pg_temp.i('a2')), now() + interval '20 seconds', 'the first ends when the second goes out');
select public.withdraw_late_message(pg_temp.i('a3'));
select is((select expires_at from public.post where id = pg_temp.i('a2')), now() + interval '12 hours', 'undone: the first stays');
select public.send_late_message(pg_temp.i('a4'), pg_temp.i('81'), 30, 'weather');
select public.send_late_message(pg_temp.i('a5'), pg_temp.i('81'), 40, 'weather');
select is((select string_agg(right(id::text, 2), ',' order by id) from public.post where trip_instance_id = pg_temp.i('81')), 'a2,a5', 'one that waits is replaced at once');
select public.withdraw_late_message(pg_temp.i('a5'));

-- ---------------------------------------------------------------- withdraw
select pg_temp.as_user('01');
select is(public.withdraw_late_message(pg_temp.i('a2')) ->> 'status', 'withdrawn', 'the office withdraws it');
select is(public.withdraw_late_message(pg_temp.i('a2')) ->> 'status', 'already_over', 'twice: nothing more');
select is((select withdrawn_at from public.post where id = pg_temp.i('a2')), now(), 'the office still sees it, as withdrawn');
select pg_temp.as_user('f8', true);
select is((select count(*) from public.post)::int, 0, 'gone from the rider app');

-- ---------------------------------------------------------------- a trip for an audience, without a route
select pg_temp.as_user('0a');
select is(public.send_late_message(pg_temp.i('b1'), pg_temp.i('83'), 1, 'road_closed') -> 'title', '{"ja": "遠足：約1分遅れ", "en": "遠足: about 1 minute late"}'::jsonb,
  'the trip''s title, in the language it has');
reset role;
update public.post set published_at = now() - interval '1 minute' where id = pg_temp.i('b1');
select is((select string_agg(d.k, '' order by d.k) from t_dev d where private.device_lists_post(d.id, pg_temp.i('b1'))), 'g', 'listed for the audience only');
select is((select recipients from private.claim_post_pushes() c where c.post_id = pg_temp.i('b1')), 1, '… and pushed to it');
select pg_temp.as_user('f7', true);
select is((select count(*) from public.post)::int, 1, 'RLS agrees: a member sees it');
select pg_temp.as_user('f1', true);
select is((select count(*) from public.post)::int, 0, '… another rider does not');

-- ---------------------------------------------------------------- the trip ends
select pg_temp.as_user('0a');
select public.send_late_message(pg_temp.i('b2'), pg_temp.i('83'), 5, 'traffic');
reset role;
update public.trip_instance set status = 'cancelled', ended_at = now() where id = pg_temp.i('83');
select is((select string_agg(right(id::text, 2) || (expires_at <= now())::text, ',') from public.post where trip_instance_id = pg_temp.i('83')), 'b1true',
  'the trip is over: its message ends, one not out yet is gone');
select pg_temp.as_user('0a');
select is(public.send_late_message(pg_temp.i('b3'), pg_temp.i('83'), 5, 'traffic') ->> 'status', 'trip_over', 'no message for a trip that is over');

-- ---------------------------------------------------------------- the switch
select pg_temp.as_user('0a');
update public.operator set crew_rider_messages = false where id = pg_temp.i('01');
select is((select crew_rider_messages from public.operator where id = pg_temp.i('01')), true, 'a driver cannot change the setting');
select pg_temp.as_user('01');
update public.operator set crew_rider_messages = false where id = pg_temp.i('01');
select pg_temp.as_user('0a');
select is(public.send_late_message(pg_temp.i('b4'), pg_temp.i('81'), 5, 'traffic') ->> 'status', 'switched_off', 'switched off by the owner');
select throws_ok($$ insert into public.post (operator_id, title, body, trip_instance_id) values (pg_temp.i('01'), '{"en": "x"}', '{"en": "x"}', pg_temp.i('81')) $$,
  '42501', null, 'a driver cannot write a post directly');

select * from finish();
rollback;
