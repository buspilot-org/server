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
select plan(58);

create function pg_temp.u(p text) returns uuid language sql immutable as $$ select ('b9200000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.i(p text) returns uuid language sql immutable as $$ select ('a9200000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.as_user(p text, p_anon boolean default false) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(p), 'role', 'authenticated', 'is_anonymous', p_anon)::text, true);
  set local role authenticated;
end $$;
-- Its post.
create function pg_temp.p(p text) returns uuid language sql as $$ select post_id from public.late_message where id = pg_temp.i(p) $$;
-- Its 20 seconds are over.
create function pg_temp.due(p text, p_ago interval default '1 second') returns integer language plpgsql as $$
declare v integer := 0; v_how text;
begin
  update public.late_message set goes_out_at = clock_timestamp() - p_ago where id = pg_temp.i(p);
  loop
    v_how := private.publish_late_message();
    exit when v_how is null;
    if v_how = 'sent' then v := v + 1; end if;
  end loop;
  -- now() stands still in this test.
  update public.post set published_at = now() - interval '1 minute' where id = pg_temp.p(p);
  return v;
end $$;
create function pg_temp.how(p text) returns text language sql as $$
  select case when sent_at is null then '-' else 'sent' end || ' ' || coalesce(ended_how, '-') from public.late_message where id = pg_temp.i(p) $$;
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
select ok((select (r ->> 'goes_out_at')::timestamptz - clock_timestamp() between interval '15 seconds' and interval '20 seconds' from t_sent), 'it goes out 20 seconds later');
select is((select r -> 'title' from t_sent), '{"ja": "東ルート：約10分遅れ", "en": "East: about 10 minutes late"}'::jsonb, 'title in both languages, with the route');
select is((select r -> 'body' ->> 'ja' from t_sent), '道路の混雑のため、バスは約10分遅れています。ご迷惑をおかけします。', 'the reason in the text');
select is(public.send_late_message(pg_temp.i('a1'), pg_temp.i('81'), 10, 'traffic') ->> 'status', 'already_sent', 'sent again: the same one');
reset role;
select is(private.publish_late_message(), null, 'nothing goes out during the 20 seconds');
select pg_temp.as_user('f1', true);
select is((select count(*) from public.post)::int + (select count(*) from public.late_message)::int, 0, '… nor is it shown');
select pg_temp.as_user('0c');
select is((select count(*) from public.late_message)::int, 0, 'a driver of another bus does not see it');
select pg_temp.as_user('0b');
select is((select count(*) from public.late_message)::int, 1, 'the crew of the trip does');

-- ---------------------------------------------------------------- undo
select pg_temp.as_user('0c');
select throws_ok($$ select public.withdraw_late_message(pg_temp.i('a1')) $$, '42501', null, 'another driver cannot take it back');
select pg_temp.as_user('0a');
select is(public.withdraw_late_message(pg_temp.i('a1')) ->> 'status', 'not_sent', 'undone in time');
select is(public.withdraw_late_message(pg_temp.i('a1')) ->> 'status', 'not_sent', '… asked again: the same answer');
select is(public.send_late_message(pg_temp.i('a1'), pg_temp.i('81'), 10, 'traffic') ->> 'status', 'taken_back', '… sent again by the phone: it stays taken back');
reset role;
select is(pg_temp.due('a1'), 0, '… and never goes out');

-- ---------------------------------------------------------------- out
select pg_temp.as_user('0b');
select is(public.send_late_message(pg_temp.i('a2'), pg_temp.i('81'), 15, 'other') ->> 'status', 'sent', 'the assistant sends one');
reset role;
select is(pg_temp.due('a2'), 1, 'it goes out');
select is(private.publish_late_message(), null, '… once');
select is((select row(created_by, send_push, category::text, route_id)::text from public.post where id = pg_temp.p('a2')),
  row(null::uuid, true, 'delay', pg_temp.i('21'))::text, 'as a post that names no driver');
select ok(exists (select 1 from public.catalog_change where row_id = pg_temp.p('a2') and table_name = 'post'), 'riders'' apps hear of it at once');
select is((select recipients from private.claim_post_pushes() c where c.post_id = pg_temp.p('a2')), 3, 'pushed to three');
select is((select string_agg(d.k, '' order by d.k) from public.post_delivery pd join t_dev d on d.id = pd.device_id where pd.post_id = pg_temp.p('a2')),
  'frt', 'those that wait for the trip today: by stop, by route, by trip; not on another weekday, muted, at another stop, or following nothing');
insert into public.stop_event (operator_id, trip_instance_id, stop_sequence, state, passed_at) values (pg_temp.i('01'), pg_temp.i('81'), 1, 'passed', now())
  on conflict (trip_instance_id, stop_sequence) do update set state = 'passed', passed_at = now();
select is((select string_agg(d.k, '' order by d.k) from t_dev d where private.device_follows_trip(d.id, pg_temp.i('81'))), 'rt', 'not to a stop the bus has left');
select pg_temp.as_user('f8', true);
select is((select title ->> 'en' from public.post), 'East: about 15 minutes late', 'shown to a rider of the route who follows nothing');

-- A newer one replaces it when it goes out, not before.
select pg_temp.as_user('0a');
select public.send_late_message(pg_temp.i('a3'), pg_temp.i('81'), 30, 'weather');
select public.send_late_message(pg_temp.i('a4'), pg_temp.i('81'), 35, 'weather');
select public.withdraw_late_message(pg_temp.i('a4'));
reset role;
select is(array[pg_temp.how('a2'), pg_temp.how('a3'), pg_temp.how('a4')], '{sent -,- replaced,- undone}', 'two quick ones, the last undone: the first stays');
select pg_temp.as_user('0a');
select is(public.send_late_message(pg_temp.i('a3'), pg_temp.i('81'), 30, 'weather') ->> 'status', 'not_sent', 'the replaced one sent again does not come back');
select public.send_late_message(pg_temp.i('a5'), pg_temp.i('81'), 40, 'weather');
reset role;
select is(pg_temp.due('a5'), 1, 'a newer one goes out');
select is(pg_temp.how('a2'), 'sent replaced', '… and ends the one before');
select is((select string_agg(case when id = pg_temp.p('a5') then 'a5' else '?' end, ',') from public.post where trip_instance_id = pg_temp.i('81') and expires_at > now() + interval '1 second'), 'a5', '… for riders too');

-- Nothing sent it for ten minutes.
select pg_temp.as_user('0a');
select public.send_late_message(pg_temp.i('a6'), pg_temp.i('81'), 45, 'weather');
reset role;
select is(pg_temp.due('a6', '11 minutes'), 0, 'too late to help: not sent');
select is(array[pg_temp.how('a5'), pg_temp.how('a6')], '{sent -,- not_sent}', '… and the one before stays');

select pg_temp.as_user('0a');
select is(public.send_late_message(pg_temp.i('a6'), pg_temp.i('81'), 45, 'weather') ->> 'status', 'not_sent', '… and the phone hears so when it asks again');

-- One that fails does not keep the others.
select public.send_late_message(pg_temp.i('a7'), pg_temp.i('81'), 46, 'weather');
reset role;
savepoint one_fails;
alter table public.post add constraint fails_for_test check (body ->> 'en' not like '%46 minutes%') not valid;
select is(pg_temp.due('a7'), 0, 'one that cannot be made a post is not sent');
select is(pg_temp.how('a7'), '- not_sent', '… and ends, so that the next ones go out');
rollback to one_fails;
select pg_temp.as_user('0a');
select public.withdraw_late_message(pg_temp.i('a7'));
reset role;

-- ---------------------------------------------------------------- withdraw
select pg_temp.as_user('01');
select is(public.withdraw_late_message(pg_temp.i('a2')) ->> 'status', 'already_over', 'a replaced one is over');
select is(public.withdraw_late_message(pg_temp.i('a5')) ->> 'status', 'withdrawn', 'the office withdraws it');
select is(public.withdraw_late_message(pg_temp.i('a5')) ->> 'status', 'withdrawn', 'twice: the same');
select is((select user_id from public.late_message where id = pg_temp.i('a5')), pg_temp.u('0a'), 'the office still sees it, with its sender');
select pg_temp.as_user('f8', true);
select is((select count(*) from public.post)::int, 0, 'gone from the rider app');

-- ---------------------------------------------------------------- a trip for an audience, without a route
select pg_temp.as_user('0a');
select is(public.send_late_message(pg_temp.i('b1'), pg_temp.i('83'), 1, 'road_closed') -> 'title', '{"ja": "遠足：約1分遅れ", "en": "遠足: about 1 minute late"}'::jsonb,
  'the trip''s title, in the language it has');
reset role;
select pg_temp.due('b1');
select is((select string_agg(d.k, '' order by d.k) from t_dev d where private.device_lists_post(d.id, pg_temp.p('b1'))), 'g', 'listed for the audience only');
select is((select recipients from private.claim_post_pushes() c where c.post_id = pg_temp.p('b1')), 1, '… and pushed to it');
select pg_temp.as_user('f7', true);
select is((select count(*) from public.post)::int, 1, 'RLS agrees: a member sees it');
select pg_temp.as_user('f1', true);
select is((select count(*) from public.post)::int, 0, '… another rider does not');
reset role;
update public.trip_instance set visible_until = now() - interval '1 minute' where id = pg_temp.i('83');
select is((select count(*) from t_dev d where private.device_lists_post(d.id, pg_temp.p('b1')))::int, 0, 'no push for a trip riders no longer see');

-- ---------------------------------------------------------------- the trip ends
select pg_temp.as_user('0a');
select public.send_late_message(pg_temp.i('b2'), pg_temp.i('83'), 5, 'traffic');
reset role;
update public.trip_instance set status = 'cancelled', ended_at = now() where id = pg_temp.i('83');
select is(array[pg_temp.how('b1'), pg_temp.how('b2')], '{sent trip_over,- trip_over}', 'the trip is over: so are its messages');
select ok((select expires_at <= now() + interval '1 second' from public.post where id = pg_temp.p('b1')), '… and riders no longer see it');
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

-- ---------------------------------------------------------------- how many, how long
select pg_temp.as_user('01');
update public.operator set crew_rider_messages = true where id = pg_temp.i('01');
reset role;
insert into public.late_message (id, operator_id, trip_instance_id, user_id, minutes, reason, goes_out_at, ended_at, ended_how)
select gen_random_uuid(), pg_temp.i('01'), pg_temp.i('81'), pg_temp.u('0a'), 5, 'other', now(), now(), 'undone' from generate_series(1, 13);
select pg_temp.as_user('0a');
select throws_ok($$ select public.send_late_message(pg_temp.i('b5'), pg_temp.i('81'), 5, 'traffic') $$, '54000', null, 'at most 20 per trip, also counting the undone ones');
reset role;
update public.late_message set created_at = now() - interval '400 days' where id = pg_temp.i('a5');
select private.purge_crew_messages();
select is((select count(*) from public.post where id = pg_temp.i('a5'))::int + (select count(*) from public.late_message where id = pg_temp.i('a5'))::int, 0,
  'deleted with the shift log, its post too');

select * from finish();
rollback;
