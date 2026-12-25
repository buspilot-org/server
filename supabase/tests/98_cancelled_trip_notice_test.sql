-- The driver hears that Office cancelled a planned timetable trip (server#513,
-- 20270320100000_cancelled_trip_notice.sql).
--
-- Operator X (Asia/Tokyo, Japanese first): owner O (01), drivers A, B, C (0a,
-- 0b, 0c), support agent S (05). Buses 1 and 2. Trips of today start at 40:00
-- or later (tomorrow afternoon), so they are ahead at any time of day.
begin;
create extension if not exists pgtap with schema extensions;
select plan(51);

create function pg_temp.u(p text) returns uuid language sql immutable as $$ select ('b9800000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.s(p text) returns uuid language sql immutable as $$ select ('b9810000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.x() returns uuid language sql immutable as $$ select 'a9800000-0000-4000-8000-000000000001'::uuid $$;
create function pg_temp.bus(p int) returns uuid language sql immutable as $$ select ('d9800000-0000-4000-8000-00000000000' || p)::uuid $$;
create function pg_temp.t(p text) returns uuid language sql immutable as $$ select ('e9800000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.i(p text) returns uuid language sql immutable as $$ select ('f9800000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.p(p text) returns uuid language sql immutable as $$ select ('c9800000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Tokyo')::date $$;
create function pg_temp.as_user(p text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(p), 'role', 'authenticated', 'session_id', pg_temp.s(p))::text, true);
  set local role authenticated;
end $$;
create function pg_temp.as_server() returns void language plpgsql as $$
begin
  reset role;
  perform set_config('request.jwt.claims', '', true);
end $$;
-- A trip and its run p_days after today, at p_hour (may be over 24).
create function pg_temp.trip(p text, p_days int, p_hour int, p_bus int default 1) returns void language sql as $$
  insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time, vehicle_id)
  values (pg_temp.t(p), pg_temp.x(), 'a9840000-0000-4000-8000-000000000001', 'a9850000-0000-4000-8000-000000000001', p_hour * 3600, case when p_bus > 0 then pg_temp.bus(p_bus) end);
  insert into public.trip_instance (id, operator_id, service_date, kind, trip_id, status, started_by)
  values (pg_temp.i(p), pg_temp.x(), pg_temp.today() + p_days, 'scheduled', pg_temp.t(p), 'planned', 'schedule') $$;
-- A planned shift p_days after today with these trips.
create function pg_temp.plan(p text, p_user text, p_days int, variadic p_trips text[]) returns void language sql as $$
  insert into public.planned_shift (id, operator_id, service_date, user_id, vehicle_id, starts_at, ends_at)
  values (pg_temp.p(p), pg_temp.x(), pg_temp.today() + p_days, pg_temp.u(p_user), pg_temp.bus(1), now() + interval '1 hour', now() + interval '47 hours');
  insert into public.planned_shift_trip (operator_id, planned_shift_id, trip_instance_id) select pg_temp.x(), pg_temp.p(p), pg_temp.i(k) from unnest(p_trips) k $$;
-- An open shift on a bus, with its crew: the first drives.
create function pg_temp.shift(p text, p_plan text, p_bus int, variadic p_crew text[]) returns void language sql as $$
  insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_by, planned_shift_id)
  values (pg_temp.s(p), pg_temp.x(), pg_temp.bus(p_bus), 'B', pg_temp.u(p_crew[1]), pg_temp.p(p_plan));
  insert into public.shift_crew (operator_id, shift_id, user_id, role)
  select pg_temp.x(), pg_temp.s(p), pg_temp.u(k), case when n = 1 then 'driver' else 'assistant' end::public.crew_role from unnest(p_crew) with ordinality c(k, n) $$;
create function pg_temp.end_shift(p text) returns void language sql as $$
  update public.shift set ended_at = now(), ended_how = 'by_hand' where id = pg_temp.s(p) $$;
-- As Office does it (office#226).
create function pg_temp.cancel(p text) returns text language sql as $$
  update public.trip_instance set status = 'cancelled' where id = pg_temp.i(p) and status = 'planned' returning status::text $$;
-- Who got a notice about the trip.
create function pg_temp.told(p text) returns text language sql security definer as $$
  select coalesce(string_agg(right(user_id::text, 2), ' ' order by user_id), '-') from public.crew_notice where trip_instance_id = pg_temp.i(p) $$;
create function pg_temp.body(p text, p_user text) returns text language sql security definer as $$
  select body from public.crew_notice where trip_instance_id = pg_temp.i(p) and user_id = pg_temp.u(p_user) $$;

insert into auth.users (id, email, is_anonymous) select pg_temp.u(k), k || '-98@example.test', false from unnest(array['01', '0a', '0b', '0c', '05']) k;
insert into auth.sessions (id, user_id, created_at, updated_at) select pg_temp.s(k), pg_temp.u(k), now(), now() from unnest(array['01', '0a', '0b', '0c', '05']) k;
insert into public.operator (id, slug, name, timezone) values (pg_temp.x(), 'cancelled-trip-notice', '{"en": "X"}', 'Asia/Tokyo');
insert into public.staff_role (operator_id, user_id, role) values
  (pg_temp.x(), pg_temp.u('01'), 'owner'), (pg_temp.x(), pg_temp.u('0a'), 'driver'), (pg_temp.x(), pg_temp.u('0b'), 'driver'), (pg_temp.x(), pg_temp.u('0c'), 'driver');
insert into private.support_agent (user_id) values (pg_temp.u('05'));
insert into public.support_access (operator_id, granted_by, valid_until) values (pg_temp.x(), pg_temp.u('01'), now() + interval '1 day');
insert into public.vehicle (id, operator_id, name, sign_in_required) values (pg_temp.bus(1), pg_temp.x(), 'Bus 1', true), (pg_temp.bus(2), pg_temp.x(), 'Bus 2', true);
insert into private.crew_push_token (session_id, user_id, operator_id, token, language) values
  (pg_temp.s('0a'), pg_temp.u('0a'), pg_temp.x(), 'tok-a', 'ja'), (pg_temp.s('0b'), pg_temp.u('0b'), pg_temp.x(), 'tok-b', 'ja');
insert into public.route (id, operator_id, name) values ('a9820000-0000-4000-8000-000000000001', pg_temp.x(), '{"ja": "朝ルートA", "en": "Morning route A"}');
insert into public.stop (id, operator_id, name, location) values
  ('a9830000-0000-4000-8000-000000000001', pg_temp.x(), '{"en": "S1"}', 'SRID=4326;POINT(135.2 34.7)'),
  ('a9830000-0000-4000-8000-000000000002', pg_temp.x(), '{"en": "S2"}', 'SRID=4326;POINT(135.21 34.7)');
insert into public.trip_pattern (id, operator_id, route_id, name) values ('a9840000-0000-4000-8000-000000000001', pg_temp.x(), 'a9820000-0000-4000-8000-000000000001', 'P');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  (pg_temp.x(), 'a9840000-0000-4000-8000-000000000001', 1, 'a9830000-0000-4000-8000-000000000001', 0, 0),
  (pg_temp.x(), 'a9840000-0000-4000-8000-000000000001', 2, 'a9830000-0000-4000-8000-000000000002', 600, 600);
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  ('a9850000-0000-4000-8000-000000000001', pg_temp.x(), 'all days', 127, '2026-01-01', '2040-12-31');

-- ---------------------------------------------------------------- the text
select is(private.cancelled_trip_text('ja', '2026-12-26 07:40', '{"ja": "朝ルートA"}', true, false),
  '12月26日（土）7:40発「朝ルートA」は運休になりました。この便の運行はありません。乗務の予定はそのままです。', 'Japanese');
select is(private.cancelled_trip_text('en', '2026-12-26 07:40', '{"ja": "朝ルートA", "en": "Morning route A"}', true, false),
  'The 7:40 trip "Morning route A" on Saturday, 26 December is cancelled. This trip won''t run. Your planned shift stays as it is.', 'English');
select is(private.cancelled_trip_text('ja', '2027-01-03 00:05', '{"en": "Night"}', false, true),
  '1月3日（日）0:05発「Night」は運休になりました。この便の運行はありません。', 'no planned shift: nothing about one; the name there is');
select is(private.cancelled_trip_text('ja', '2026-12-26 07:40', null, true, true),
  '12月26日（土）7:40発の便は運休になりました。この便の運行はありません。乗務の予定はそのままです。この乗務で予定している便は、今のところほかにありません。乗務の予定が変わるときは、あらためてお知らせします。', 'the last trip of the shift');
select is(private.cancelled_trip_text('en', '2026-12-26 07:40', null, true, true),
  'The 7:40 trip on Saturday, 26 December is cancelled. This trip won''t run. Your planned shift stays as it is. There are no other trips planned for this shift right now. If your shift changes, we will let you know.', '… in English');

select is(private.cancelled_trip_text('ja', '2026-12-26 07:40', '{"ja": "", "en": ""}', false, false),
  '12月26日（土）7:40発の便は運休になりました。この便の運行はありません。', 'an empty route name is none');

-- ---------------------------------------------------------------- tomorrow
select pg_temp.trip('01', 1, 30), pg_temp.trip('02', 1, 32), pg_temp.plan('01', '0a', 1, '01', '02');
delete from private.planned_shift_change;
select pg_temp.as_user('01');
select is(pg_temp.cancel('01'), 'cancelled', 'Office cancels tomorrow''s trip');
select is(pg_temp.told('01'), '0a', 'the person planned for it gets a notice');
select matches(pg_temp.body('01', '0a'), '6:00発「朝ルートA」は運休になりました。.*そのままです。$', 'with the time of day it leaves, and that the shift stays');
select is((select created_by from public.crew_notice where trip_instance_id = pg_temp.i('01')), pg_temp.u('01'), 'Office sees who cancelled');
select is(pg_temp.cancel('01'), null, 'somebody else cancels at the same time: nothing left to cancel');
select is(pg_temp.told('01'), '0a', '… and one notice');
select pg_temp.cancel('02');
select matches(pg_temp.body('02', '0a'), 'ほかにありません。.*お知らせします。$', 'the last trip: no other one in the shift');
select pg_temp.as_user('0a');
select is((select count(*) from public.crew_notice)::int, 2, 'A reads both');
select pg_temp.as_user('0b');
select is((select count(*) from public.crew_notice)::int, 0, 'B reads none');
select pg_temp.as_server();
select is((select count(*) from public.planned_shift where id = pg_temp.p('01'))::int, 1, 'the shift stays');
select is((select count(*) from private.planned_shift_change)::int, 0, '… and is no change of the plan');
select is((select string_agg(token, ' ') from private.claim_crew_notice_pushes()), 'tok-a tok-a', 'A gets the pushes');

-- Planned again and cancelled once more: no second notice.
update public.trip_instance set status = 'planned' where id = pg_temp.i('01');
select pg_temp.as_user('01');
select pg_temp.cancel('01');
select is(pg_temp.told('01'), '0a', 'one notice per trip and person');

-- Taken back by the office, the trip planned again, and cancelled for real.
update public.crew_notice set withdrawn_at = now() where trip_instance_id = pg_temp.i('01');
select pg_temp.as_server();
update public.trip_instance set status = 'planned' where id = pg_temp.i('01');
select pg_temp.as_user('01');
select pg_temp.cancel('01');
select is((select count(*) from public.crew_notice where trip_instance_id = pg_temp.i('01') and withdrawn_at is null)::int, 1, 'after a notice was taken back: a new one');

-- Trips the shift only gets with the day's runs count as others.
select pg_temp.as_server();
select pg_temp.trip('03', 1, 31), pg_temp.trip('04', 2, 31), pg_temp.plan('03', '0a', 1, '03');
insert into public.planned_shift_timetable_trip (operator_id, planned_shift_id, trip_id) values (pg_temp.x(), pg_temp.p('03'), pg_temp.t('04'));
select pg_temp.as_user('01');
select pg_temp.cancel('03');
select matches(pg_temp.body('03', '0a'), 'そのままです。$', 'a trip still to be linked: not the last one');

-- ---------------------------------------------------------------- nobody to tell
select pg_temp.as_server();
select pg_temp.trip('05', 1, 30), pg_temp.trip('06', 1, 31), pg_temp.plan('06', null, 1, '06'), pg_temp.trip('07', -2, 10), pg_temp.plan('07', '0a', -2, '07');
select pg_temp.shift('b1', null, 1, '0b');
select pg_temp.as_user('01');
select is(pg_temp.cancel('05'), 'cancelled', 'a trip in no plan is cancelled');
select is(pg_temp.told('05'), '-', '… and nobody is told: who drives bus 1 today may not drive it tomorrow');
select pg_temp.cancel('06');
select is(pg_temp.told('06'), '-', 'a planned shift without a person');
select pg_temp.cancel('07');
select is(pg_temp.told('07'), '-', 'a trip that is over');

-- ---------------------------------------------------------------- today, on duty
select pg_temp.as_server();
select pg_temp.trip('11', 0, 40), pg_temp.trip('12', 0, 41), pg_temp.plan('12', '0a', 0, '12'), pg_temp.trip('13', 0, 42, 2), pg_temp.trip('14', 0, 43, 0);
select pg_temp.as_user('01');
select pg_temp.cancel('11');
select is(pg_temp.told('11'), '0b', 'no plan: the crew on its bus today');
select matches(pg_temp.body('11', '0b'), 'この便の運行はありません。$', '… and nothing about a planned shift');
select pg_temp.cancel('12');
select is(pg_temp.told('12'), '0a', 'planned for A, who has yet to come: A, not who is on the bus now');
select pg_temp.cancel('13');
select is(pg_temp.told('13'), '-', 'another bus without a shift: nobody');
select pg_temp.cancel('14');
select is(pg_temp.told('14'), '-', 'a trip any bus may run, in no plan: nobody');
select pg_temp.as_server();
select is((select count(*) from private.claim_crew_notice_pushes() where token = 'tok-b')::int, 0, 'no push during the open shift');

-- B took over A's planned shift, with C on board.
select pg_temp.end_shift('b1');
select pg_temp.trip('21', 0, 40), pg_temp.trip('22', 0, 41), pg_temp.trip('23', 0, 42), pg_temp.trip('24', 0, 43), pg_temp.plan('21', '0a', 0, '21', '22', '23', '24');
select pg_temp.shift('b2', '21', 1, '0b', '0c');
select pg_temp.as_user('01');
select pg_temp.cancel('21');
select is(pg_temp.told('21'), '0b 0c', 'the shift was started by B: B and the assistant, not A');
-- C left; the shift went on to a new one that does not name the plan.
select pg_temp.as_server();
update public.shift_crew set left_at = now() where shift_id = pg_temp.s('b2') and user_id = pg_temp.u('0c');
select pg_temp.as_user('01');
select pg_temp.cancel('22');
select is(pg_temp.told('22'), '0b', 'who left is not told');
select pg_temp.as_server();
select pg_temp.end_shift('b2');
select pg_temp.shift('b3', null, 1, '0c');
select pg_temp.as_user('01');
select pg_temp.cancel('23');
select is(pg_temp.told('23'), '0c', 'handed over: who has the bus now');

-- The crew cancels their own trip.
select pg_temp.as_user('0c');
select is(public.end_trip_early(pg_temp.i('24')) ->> 'status', 'cancelled', 'the crew cancels from the bus');
select is(pg_temp.told('24'), '-', '… and no notice');
-- … and the later trip of a colleague who has yet to come.
select pg_temp.as_server();
select pg_temp.trip('25', 0, 44), pg_temp.plan('25', '0b', 0, '25');
select pg_temp.as_user('0c');
select is(public.end_trip_early(pg_temp.i('25')) ->> 'status', 'cancelled', 'a driver cancels a colleague''s later trip on the bus');
select is(pg_temp.told('25'), '0b', '… and the colleague is told');
select pg_temp.as_server();
select is((select created_by from public.crew_notice where trip_instance_id = pg_temp.i('25')), null, '… without the driver''s name');
select pg_temp.end_shift('b3');

-- The owner drives with A on board; tomorrow is A's trip.
select pg_temp.trip('31', 0, 40), pg_temp.trip('32', 1, 30), pg_temp.plan('32', '0a', 1, '32'), pg_temp.trip('33', 1, 31), pg_temp.plan('33', '01', 1, '33');
select pg_temp.shift('b4', null, 1, '01', '0a');
select pg_temp.as_user('01');
select pg_temp.cancel('31');
select is(pg_temp.told('31'), '-', 'an owner who drives the bus cancels: the crew knows');
select is(public.end_trip_early(pg_temp.i('32')) ->> 'status', 'cancelled', 'end_trip_early from Office');
select is(pg_temp.told('32'), '0a', '… tells A about tomorrow');
select pg_temp.cancel('33');
select is(pg_temp.told('33'), '-', 'their own trip: they know');

-- ---------------------------------------------------------------- others who cancel
select pg_temp.as_server();
select pg_temp.trip('41', 1, 30), pg_temp.plan('41', '0b', 1, '41'), pg_temp.trip('42', 1, 31), pg_temp.plan('42', '0b', 1, '42'), pg_temp.trip('43', 1, 32), pg_temp.plan('43', '0b', 1, '43');
select pg_temp.as_user('05');
select pg_temp.cancel('41');
select is(pg_temp.told('41'), '0b', 'support cancels: B is told');
select pg_temp.as_server();
select is((select created_by from public.crew_notice where trip_instance_id = pg_temp.i('41')), null, '… without support''s name');
select pg_temp.cancel('42');
select is(pg_temp.told('42'), '-', 'not by a person (no sign-in): no notice');

-- A trip past midnight has the date it really leaves on.
select pg_temp.trip('44', 1, 25), pg_temp.plan('44', '0b', 1, '44');
select pg_temp.as_user('01');
select pg_temp.cancel('44');
select is(split_part(pg_temp.body('44', '0b'), '（', 1), to_char(pg_temp.today() + 2, 'FMMM"月"FMDD"日"'), '25:00 is the day after');
select pg_temp.as_server();
select lives_ok($$ delete from public.trip_instance where id = pg_temp.i('44') $$, 'a run with a notice can be deleted');
select is((select count(*) from public.crew_notice where user_id = pg_temp.u('0b') and body like '%1:00発%' and trip_instance_id is null)::int, 1, '… and the notice stays');

-- ---------------------------------------------------------------- the daily limit
update private.operator_row_limit set max_rows = 1 where table_name = 'crew_notice';
delete from private.operator_daily_rows where table_name = 'crew_notice';
update public.operator set languages = '{en,ja}' where id = pg_temp.x();
select pg_temp.as_user('01');
insert into public.crew_notice (operator_id, body) values (pg_temp.x(), 'by hand');
select pg_temp.cancel('43');
select matches(pg_temp.body('43', '0b'), '^The 8:00 trip "Morning route A" on .* right now\. If your shift', 'the limit never stops a cancellation; English first here');
select throws_ok($$ insert into public.crew_notice (operator_id, body) values (pg_temp.x(), 'one more') $$, null, null, 'notices by hand still have it');

select * from finish();
rollback;
