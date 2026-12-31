-- Riders are told when a route they follow pauses (server#260,
-- 20270314100000_paused_follows.sql).
--
-- Operator X (Asia/Tokyo, plan small): route R1 with one trip a day at 08:00
-- (last stop 08:30), route R2 without a timetable. S1 is on R1, S2 on R2.
-- Devices A and C have a push target, B has none. The job takes the time:
-- day 1 is tomorrow in Tokyo, when X drops to Free at 07:30.
begin;
create extension if not exists pgtap with schema extensions;
select plan(62);

create function pg_temp.id(p text) returns uuid language sql immutable as $$ select ('a2600000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.at(p_days int, p_time time) returns timestamptz language sql stable as $$
  select (((now() at time zone 'Asia/Tokyo')::date + p_days) + p_time) at time zone 'Asia/Tokyo' $$;
create function pg_temp.day(p_days int) returns date language sql stable as $$ select (now() at time zone 'Asia/Tokyo')::date + p_days $$;
-- The follows with the note, and those with a push asked for, by their last two characters.
create function pg_temp.noted() returns text language sql as $$
  select coalesce(string_agg(right(id::text, 2), ' ' order by id), '-') from public.subscription where operator_id = pg_temp.id('01') and live_paused_at is not null $$;
create function pg_temp.asked() returns text language sql as $$
  select coalesce(string_agg(right(id::text, 2), ' ' order by id), '-') from public.subscription where operator_id = pg_temp.id('01') and pause_push_requested_at is not null $$;
create function pg_temp.job(p_days int, p_time time) returns void language sql as $$ select private.tell_paused_follows(pg_temp.at(p_days, p_time)) $$;
-- X's plan, changed at that time.
create function pg_temp.set_plan(p_plan text, p_days int, p_time time) returns void language plpgsql as $$
begin
  update public.operator set plan = p_plan where id = pg_temp.id('01');
  update private.route_pause set since = pg_temp.at(p_days, p_time) where operator_id = pg_temp.id('01');
end $$;

insert into public.operator (id, slug, name, timezone, plan, default_visibility) values
  (pg_temp.id('01'), 'pause-x', '{"en": "X"}', 'Asia/Tokyo', 'small', 'public'),
  (pg_temp.id('02'), 'pause-y', '{"en": "Y"}', 'Asia/Tokyo', 'demo', 'public');
insert into public.route (id, operator_id, name) values
  (pg_temp.id('11'), pg_temp.id('01'), '{"en": "R1"}'), (pg_temp.id('12'), pg_temp.id('01'), '{"en": "R2"}');
insert into public.stop (id, operator_id, name, location) values
  (pg_temp.id('21'), pg_temp.id('01'), '{"en": "S1"}', 'SRID=4326;POINT(135.19 34.69)'),
  (pg_temp.id('22'), pg_temp.id('01'), '{"en": "S2"}', 'SRID=4326;POINT(135.29 34.69)'),
  (pg_temp.id('23'), pg_temp.id('01'), '{"en": "End"}', 'SRID=4326;POINT(135.39 34.69)');
insert into public.trip_pattern (id, operator_id, route_id, name) values
  (pg_temp.id('31'), pg_temp.id('01'), pg_temp.id('11'), 'P1'), (pg_temp.id('32'), pg_temp.id('01'), pg_temp.id('12'), 'P2');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  (pg_temp.id('01'), pg_temp.id('31'), 1, pg_temp.id('21'), 0, 0), (pg_temp.id('01'), pg_temp.id('31'), 2, pg_temp.id('23'), 1800, 1800),
  (pg_temp.id('01'), pg_temp.id('32'), 1, pg_temp.id('22'), 0, 0), (pg_temp.id('01'), pg_temp.id('32'), 2, pg_temp.id('23'), 1800, 1800);
-- Also on national holidays: the days here are counted from today.
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date, skip_national_holidays) values
  (pg_temp.id('41'), pg_temp.id('01'), 'Daily', 127, pg_temp.day(-10), pg_temp.day(200), false);
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time) values
  (pg_temp.id('51'), pg_temp.id('01'), pg_temp.id('31'), pg_temp.id('41'), 8 * 3600);
insert into auth.users (id) values (pg_temp.id('a0')), (pg_temp.id('b0')), (pg_temp.id('c0'));
insert into public.device (id, push_token, language) values
  (pg_temp.id('a0'), 'token-a', 'ja'), (pg_temp.id('b0'), null, 'ja'), (pg_temp.id('c0'), 'token-c', 'en');
insert into public.subscription (id, operator_id, device_id, scope, stop_id, trip_id, live_paused_at, pause_push_requested_at) values
  (pg_temp.id('a1'), pg_temp.id('01'), pg_temp.id('a0'), 'stop', pg_temp.id('21'), null, now(), now()),
  (pg_temp.id('a2'), pg_temp.id('01'), pg_temp.id('a0'), 'trip', pg_temp.id('21'), pg_temp.id('51'), null, null),
  (pg_temp.id('b1'), pg_temp.id('01'), pg_temp.id('b0'), 'routes', pg_temp.id('21'), null, null, null),
  (pg_temp.id('c1'), pg_temp.id('01'), pg_temp.id('c0'), 'stop', pg_temp.id('22'), null, null, null),
  (pg_temp.id('c2'), pg_temp.id('01'), pg_temp.id('c0'), 'stop', pg_temp.id('21'), null, null, null);
insert into public.subscription_route (operator_id, subscription_id, route_id) values (pg_temp.id('01'), pg_temp.id('b1'), pg_temp.id('11'));
update public.subscription set muted_until = pg_temp.at(4, '00:00') where id = pg_temp.id('c2');

select is(pg_temp.noted() || pg_temp.asked(), '--', 'a new follow never comes with a note or a push, whatever the client writes');

-- Limits off: nothing pauses, whatever the plan.
select pg_temp.set_plan('free', 1, '07:30');
select is_empty('select 1 from private.route_pause', 'limits off (also self-hosted): no operator is paused');
select pg_temp.job(5, '12:00');
select is(pg_temp.noted(), '-', 'limits off: no note');

-- Limits on, plan with scheduled routes.
select pg_temp.set_plan('small', 1, '07:30');
update private.billing_setting set enforce_limits = true;
select is_empty('select 1 from private.route_pause', 'plan small has scheduled routes: not paused');
select private.create_trip_instances(pg_temp.day(1), pg_temp.day(2), pg_temp.id('01'));

-- Day 1, 07:30: X drops to Free. Today's and tomorrow's trips are there already.
select pg_temp.set_plan('free', 1, '07:30');
select results_eq('select operator_id from private.route_pause', $$ values (pg_temp.id('01')) $$,
  'the plan change pauses X at once; plan demo never pauses');
select is((select count(*)::int from public.trip_instance where operator_id = pg_temp.id('01')), 2, 'trips already created stay');
select is(private.create_trip_instances(pg_temp.day(3), pg_temp.day(3), pg_temp.id('01')), 0, 'the scheduler adds none');
select pg_temp.job(1, '07:35');
select is(pg_temp.noted(), '-', 'at once: no note');

-- Day 1: the bus runs. Day 2: after 24 hours, before and while the bus runs.
update public.trip_instance set status = 'active', started_at = pg_temp.at(1, '08:00') where operator_id = pg_temp.id('01') and service_date = pg_temp.day(1);
update public.trip_instance set status = 'completed', ended_at = pg_temp.at(1, '08:31') where operator_id = pg_temp.id('01') and service_date = pg_temp.day(1);
select pg_temp.job(1, '20:00');
select is(pg_temp.noted(), '-', 'day 1, evening: tomorrow''s bus is still shown live, no note');
select pg_temp.job(2, '07:40');
select is(pg_temp.noted(), '-', 'day 2, 24 hours later: today''s bus is still to come, no note');
update public.trip_instance set status = 'active', started_at = pg_temp.at(2, '08:00') where operator_id = pg_temp.id('01') and service_date = pg_temp.day(2);
select pg_temp.job(2, '08:10');
select is(pg_temp.noted(), '-', 'never while the bus runs');
savepoint before_note;

-- A bus that never started, or was left open.
update public.trip_instance set status = 'planned', started_at = null where operator_id = pg_temp.id('01') and service_date = pg_temp.day(2);
select pg_temp.job(2, '09:25');
select is(pg_temp.noted(), '-', 'a bus that has not started may be late: an hour to spare');
select pg_temp.job(2, '09:35');
select is(pg_temp.noted(), 'a1 a2 b1 c2', 'then it no longer holds the note back');
rollback to savepoint before_note;
select pg_temp.job(2, '20:30');
select is(pg_temp.noted(), 'a1 a2 b1 c2', 'nor does a trip left open for 12 hours');
rollback to savepoint before_note;

-- The last bus is over.
update public.trip_instance set status = 'completed', ended_at = pg_temp.at(2, '08:31') where operator_id = pg_temp.id('01') and service_date = pg_temp.day(2);
select pg_temp.job(2, '08:35');
select is(pg_temp.noted(), 'a1 a2 b1 c2', 'after the last bus: the follows on R1, by stop, trip and route');
select is((select live_paused_at from public.subscription where id = pg_temp.id('c1')), null, 'not the follow of a stop without a timetable');
select is(pg_temp.asked(), 'a1 a2', 'the push is asked for, not without a push target nor while alerts are off');
select results_eq($$ select count(*)::int from public.follow_notice where operator_id = pg_temp.id('01') $$, array[0], 'no follow ended');

-- The engine takes it once for the device, in the daytime.
select is(private.claim_pause_push(pg_temp.id('a0'), pg_temp.id('01'), pg_temp.at(2, '09:06')), null, 'a request older than 30 minutes is not pushed');
savepoint claim;
update public.subscription set pause_push_requested_at = pg_temp.at(2, '20:55') where pause_push_requested_at is not null;
select is(private.claim_pause_push(pg_temp.id('a0'), pg_temp.id('01'), pg_temp.at(2, '21:05')), null, 'nor one the engine gets to after 21:00');
select is(private.claim_pause_push(pg_temp.id('a0'), pg_temp.id('01'), pg_temp.at(2, '20:56')), 240, 'a late one may arrive until 21:00');
rollback to savepoint claim;
select is(private.claim_pause_push(pg_temp.id('a0'), pg_temp.id('02'), pg_temp.at(2, '08:36')), null, 'nothing for another operator');
select is(private.claim_pause_push(pg_temp.id('a0'), pg_temp.id('01'), pg_temp.at(2, '08:36')), 12 * 3600 + 24 * 60, 'the push may arrive until 21:00');
select is(pg_temp.asked(), '-', 'one push for both follows');
savepoint changed;
delete from public.subscription where device_id = pg_temp.id('a0');
insert into public.subscription (id, operator_id, device_id, scope, stop_id) values
  (pg_temp.id('a9'), pg_temp.id('01'), pg_temp.id('a0'), 'stop', pg_temp.id('21'));
select pg_temp.job(2, '08:40');
select is(pg_temp.noted() || ' / ' || pg_temp.asked(), 'a9 b1 c2 / -', 'a follow changed or made again after the push: the note, no second push');
rollback to savepoint changed;
select is(private.claim_pause_push(pg_temp.id('a0'), pg_temp.id('01'), pg_temp.at(2, '08:36')), null, 'only once');
select pg_temp.job(2, '12:00');
select pg_temp.job(3, '12:00');
select is(pg_temp.asked(), '-', 'never asked for again during the pause');
select pg_temp.job(4, '12:00');
select is(pg_temp.asked(), 'c2', 'alerts on again: told then');
select pg_temp.job(4, '14:00');
select is((select pause_push_requested_at from public.subscription where id = pg_temp.id('c2')), pg_temp.at(4, '12:00'), 'not asked again at once');
select pg_temp.job(4, '15:05');
select is((select pause_push_requested_at from public.subscription where id = pg_temp.id('c2')), pg_temp.at(4, '15:05'), 'asked again when nobody took it for 3 hours');
select pg_temp.job(40, '12:00');
select is(pg_temp.asked(), 'c2', 'a long pause is not told again after 30 days');
savepoint told;

-- A single trip along the route on Free: shown live, so no note meanwhile.
insert into public.trip_instance (id, operator_id, service_date, kind, pattern_id, title, planned_start) values
  (pg_temp.id('61'), pg_temp.id('01'), pg_temp.day(41), 'live', pg_temp.id('31'), '{"en": "Extra"}', pg_temp.at(41, '15:00'));
select pg_temp.job(40, '13:00');
select is(pg_temp.noted() || ' / ' || pg_temp.asked(), 'a2 / -', 'a single trip tomorrow along the route: no note and no push, but for the follow of a departure');
select pg_temp.job(41, '16:25');
select is(pg_temp.noted(), 'a2', 'it may start late');
select pg_temp.job(41, '16:35');
select is(pg_temp.noted() || ' / ' || pg_temp.asked(), 'a1 a2 b1 c2 / c2', 'an hour after its planned end the note is back, and no second push');
insert into public.audience (id, operator_id, name) values (pg_temp.id('71'), pg_temp.id('01'), '{"en": "Team"}');
insert into public.trip_instance (id, operator_id, service_date, kind, pattern_id, title) values
  (pg_temp.id('62'), pg_temp.id('01'), pg_temp.day(42), 'live', pg_temp.id('31'), '{"en": "For a team"}');
insert into public.trip_instance_audience (operator_id, trip_instance_id, audience_id) values (pg_temp.id('01'), pg_temp.id('62'), pg_temp.id('71'));
select pg_temp.job(42, '09:00');
select is(pg_temp.noted(), 'a1 a2 b1 c2', 'a trip for a group changes nothing');
rollback to savepoint told;

-- A bus past midnight belongs to the day before.
update public.trip set start_time = 24 * 3600 + 1800 where id = pg_temp.id('51');
insert into public.trip_instance (id, operator_id, service_date, kind, trip_id, pattern_id) values
  (pg_temp.id('63'), pg_temp.id('01'), pg_temp.day(41), 'scheduled', pg_temp.id('51'), pg_temp.id('31'));
select pg_temp.job(42, '01:55');
select is(pg_temp.noted(), '-', 'a bus at 24:30: no note until an hour after its end at 25:00');
select pg_temp.job(42, '02:05');
select is(pg_temp.noted(), 'a1 a2 b1 c2', 'then the note, in the night');
rollback to savepoint told;

-- A route the rider may not see is nothing to tell about.
insert into public.audience (id, operator_id, name) values (pg_temp.id('71'), pg_temp.id('01'), '{"en": "Team"}');
insert into public.audience_route (operator_id, audience_id, route_id) values (pg_temp.id('01'), pg_temp.id('71'), pg_temp.id('11'));
insert into public.membership (operator_id, audience_id, device_id, revoked_at) values
  (pg_temp.id('01'), pg_temp.id('71'), pg_temp.id('a0'), null), (pg_temp.id('01'), pg_temp.id('71'), pg_temp.id('b0'), now());
update public.route set visibility = 'invited_map' where id = pg_temp.id('11');
select pg_temp.job(40, '13:00');
select is(pg_temp.noted(), 'a1 a2', 'a route for members: only for a device that is one now');
rollback to savepoint told;

-- Follows of one device that pause at different hours: one push.
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date, skip_national_holidays) values
  (pg_temp.id('42'), pg_temp.id('01'), 'Later', 127, pg_temp.day(-10), pg_temp.day(200), false);
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time) values
  (pg_temp.id('52'), pg_temp.id('01'), pg_temp.id('32'), pg_temp.id('42'), 17 * 3600);
update public.subscription set pause_push_requested_at = null where id = pg_temp.id('c2');
insert into private.pause_told values (pg_temp.id('c0'), pg_temp.id('01'), pg_temp.at(4, '15:06'));
select pg_temp.job(4, '18:35');
select is(pg_temp.noted() || ' / ' || pg_temp.asked(), 'a1 a2 b1 c1 c2 / -', 'another stop of a device that was told: the note, no second push');
rollback to savepoint told;

-- A follow made during the pause.
insert into public.subscription (id, operator_id, device_id, scope, stop_id) values
  (pg_temp.id('a3'), pg_temp.id('01'), pg_temp.id('a0'), 'stop', pg_temp.id('23'));
select pg_temp.job(4, '16:00');
select pg_temp.job(4, '16:30');
select is(pg_temp.noted(), 'a1 a2 a3 b1 c2', 'a follow made during the pause has the note');
select is(pg_temp.asked(), 'c2', 'and no push to a device that was told');

-- The rider sees it and cannot write it.
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.id('a0'), 'role', 'authenticated')::text, true);
select is((select count(*)::int from public.subscription where live_paused_at is not null), 3, 'riders read the note of their own follows only');
select throws_ok($$ update public.subscription set live_paused_at = null $$, '42501', null, 'and cannot take it off');
select throws_ok($$ select private.claim_pause_push(pg_temp.id('a0'), pg_temp.id('01')) $$, '42501', null, 'nor claim the push');
reset role;
select set_config('request.jwt.claims', '', true);

-- The timetable goes: nothing is paused any more.
savepoint timetable;
update public.service_calendar set end_date = pg_temp.day(4) where id = pg_temp.id('41');
select pg_temp.job(5, '09:00');
select is(pg_temp.noted(), '-', 'a timetable that is over is not paused');
rollback to savepoint timetable;

-- X chooses a plan: the note goes at once, in the same transaction.
select pg_temp.set_plan('small', 5, '10:00');
select is(pg_temp.noted() || pg_temp.asked(), '--', 'a plan again: the note and a waiting push are gone at once');
select is_empty('select 1 from private.route_pause', 'and X is not paused');
select is((select count(*)::int from public.subscription where operator_id = pg_temp.id('01')), 6, 'all follows are kept');

-- Back and forth: 24 hours each time, the note again, no second push.
delete from public.trip_instance where operator_id = pg_temp.id('01');
select pg_temp.set_plan('free', 6, '10:00');
select pg_temp.job(6, '20:00');
select is(pg_temp.noted(), '-', 'Free again: 24 hours count anew');
select pg_temp.job(7, '10:05');
select is(pg_temp.noted(), 'a1 a2 a3 b1 c2', 'then the note is back');
select is(pg_temp.asked(), 'c2', 'no second push within 30 days; c2 was never told');

-- Told long ago: once more.
savepoint long_ago;
update private.pause_told set told_at = pg_temp.at(6, '10:00') - interval '31 days';
select pg_temp.job(7, '10:10');
select is(pg_temp.asked(), 'a1 a2 a3 c2', 'a push again when the last one was more than 30 days before this pause');
rollback to savepoint long_ago;

-- Night: the note, and the push in the morning.
select pg_temp.set_plan('small', 8, '10:00');
delete from private.pause_told;
update public.subscription set muted_until = null where operator_id = pg_temp.id('01');
select pg_temp.set_plan('free', 8, '21:00');
select pg_temp.job(9, '21:00');
select is(pg_temp.noted() || ' / ' || pg_temp.asked(), 'a1 a2 a3 b1 c2 / -', '21:00: the note, no push');
select pg_temp.job(9, '22:00');
select pg_temp.job(10, '06:55');
select is(pg_temp.asked(), '-', '06:55: still none');
select pg_temp.job(10, '07:00');
select is(pg_temp.asked(), 'a1 a2 a3 c2', '07:00: the push');

-- An override: allowed until a date, which tells nobody when it is over.
insert into public.operator_entitlement_override (operator_id, key, value, reason) values (pg_temp.id('01'), 'scheduled_routes', 'true', 'test');
select is(pg_temp.noted(), '-', 'an override that allows the routes takes the note off at once');
update public.operator_entitlement_override set valid_until = now() - interval '1 minute' where operator_id = pg_temp.id('01');
delete from private.route_pause;
select pg_temp.job(12, '10:00');
select isnt_empty('select 1 from private.route_pause', 'the job sees an override that has run out');
update private.billing_setting set enforce_limits = false;
select is_empty('select 1 from private.route_pause', 'limits off again: nothing is paused');


-- An operator's own import has no plan to pause.
update private.billing_setting set enforce_limits = true;
select isnt_empty('select 1 from private.route_pause', 'limits on: X is paused again');
update public.operator set source = 'import' where id = pg_temp.id('01');
select is_empty('select * from private.operators_without_scheduled_routes()', 'an imported operator is never paused');
update public.operator set source = 'office' where id = pg_temp.id('01');

-- What fails here never stops a change of the plan.
create or replace function private.sync_route_pauses(p_now timestamptz default now()) returns void language plpgsql as $$
begin raise exception 'broken'; end $$;
select lives_ok($$ update public.operator set plan = 'small' where id = pg_temp.id('01') $$, 'a failing sync does not stop the change of the plan');
select is((select plan from public.operator where id = pg_temp.id('01')), 'small', 'the plan is changed');

select * from finish();
rollback;
