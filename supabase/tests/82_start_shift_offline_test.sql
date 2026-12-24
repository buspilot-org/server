-- Starting a shift without signal (20270222110000_start_shift_offline.sql,
-- vehicle-app#186 item 7): start_shift with the phone's ID and time, two
-- shifts on one bus, the office's note, the checks, bus screens.
--
-- Fixture
--   operator A: owner OW, editor E, drivers D1, D2 (V1, V2), D3 (V2 only)
--   operator O: owner U
--   V1, V2 (sign-in), V3 (its own tracker, D1)
--   an alcohol check and a vehicle check before the shift
begin;
create extension if not exists pgtap with schema extensions;
select plan(76);

insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values
  ('b8100000-0000-4000-8000-0000000000a1', 'ow-sso@example.test', false, '{}'),
  ('b8100000-0000-4000-8000-0000000000e1', 'e-sso@example.test', false, '{}'),
  ('b8100000-0000-4000-8000-0000000000d1', 'd1-sso@example.test', false, '{}'),
  ('b8100000-0000-4000-8000-0000000000d2', 'd2-sso@example.test', false, '{}'),
  ('b8100000-0000-4000-8000-0000000000d3', 'd3-sso@example.test', false, '{}'),
  ('b8100000-0000-4000-8000-0000000000f1', 'u-sso@example.test', false, '{}'),
  ('b8100000-0000-4000-8000-000000000051', 'bus-sso@bus-screen.buspilot.invalid', false, '{}');
insert into public.operator (id, slug, name) values
  ('a8100000-0000-4000-8000-000000000001', 'start-offline-test', '{"en": "A"}'),
  ('a8100000-0000-4000-8000-000000000002', 'start-offline-other', '{"en": "O"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('a8100000-0000-4000-8000-000000000001', 'b8100000-0000-4000-8000-0000000000a1', 'owner'),
  ('a8100000-0000-4000-8000-000000000001', 'b8100000-0000-4000-8000-0000000000e1', 'editor'),
  ('a8100000-0000-4000-8000-000000000001', 'b8100000-0000-4000-8000-0000000000d1', 'driver'),
  ('a8100000-0000-4000-8000-000000000001', 'b8100000-0000-4000-8000-0000000000d2', 'driver'),
  ('a8100000-0000-4000-8000-000000000001', 'b8100000-0000-4000-8000-0000000000d3', 'driver'),
  ('a8100000-0000-4000-8000-000000000002', 'b8100000-0000-4000-8000-0000000000f1', 'owner');
insert into public.vehicle (id, operator_id, name, sign_in_required) values
  ('a8110000-0000-4000-8000-000000000001', 'a8100000-0000-4000-8000-000000000001', 'V1', true),
  ('a8110000-0000-4000-8000-000000000002', 'a8100000-0000-4000-8000-000000000001', 'V2', true),
  ('a8110000-0000-4000-8000-000000000003', 'a8100000-0000-4000-8000-000000000001', 'V3', false);
insert into public.driver_vehicle (operator_id, user_id, vehicle_id)
select 'a8100000-0000-4000-8000-000000000001', u, v from (values
  ('b8100000-0000-4000-8000-0000000000d1'::uuid, 'a8110000-0000-4000-8000-000000000001'::uuid),
  ('b8100000-0000-4000-8000-0000000000d1', 'a8110000-0000-4000-8000-000000000002'),
  ('b8100000-0000-4000-8000-0000000000d1', 'a8110000-0000-4000-8000-000000000003'),
  ('b8100000-0000-4000-8000-0000000000d2', 'a8110000-0000-4000-8000-000000000001'),
  ('b8100000-0000-4000-8000-0000000000d2', 'a8110000-0000-4000-8000-000000000002'),
  ('b8100000-0000-4000-8000-0000000000d3', 'a8110000-0000-4000-8000-000000000002')) x(u, v);

create function pg_temp.as_user(p text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', 'b8100000-0000-4000-8000-0000000000' || p, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.v(n integer) returns uuid language sql as $$ select ('a8110000-0000-4000-8000-00000000000' || n)::uuid $$;
create function pg_temp.s(n integer) returns uuid language sql as $$ select ('a8120000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid $$;
create function pg_temp.dev(p text) returns text language sql as $$ select 'PHONE-SSO-' || p || '-00000' $$;
-- A start sent later: shift n on vehicle v with phone p, started p_ago ago.
create function pg_temp.late(n integer, v integer, p text, p_ago interval) returns jsonb language sql as $$
  select public.start_shift(pg_temp.v(v), pg_temp.dev(p), null, false, pg_temp.s(n), now() - p_ago)
$$;
create temporary table t (key text primary key, val jsonb);
grant all on t to authenticated;
grant execute on all functions in schema pg_temp to authenticated;

set local role authenticated;

-- -----------------------------------------------------------------------------
-- One shift, however often it is sent
-- -----------------------------------------------------------------------------

select pg_temp.as_user('d1');
insert into t values ('s1', pg_temp.late(1, 1, 'D1', '3 hours'));
select is((select val ->> 'status' from t where key = 's1'), 'started', 'a start sent later is taken');
select is((select val -> 'shift' ->> 'id' from t where key = 's1'), pg_temp.s(1)::text, 'the phone''s ID is the shift''s');
select is((select (val -> 'shift' ->> 'started_at')::timestamptz from t where key = 's1'), now() - interval '3 hours', 'with the driver''s own time');
select is((select val -> 'shift' -> 'started_offline' from t where key = 's1'), 'true'::jsonb, 'marked as started without signal');
select is((select val -> 'open_shifts' from t where key = 's1'), '[]'::jsonb, 'nobody else has the bus');
select is(
  (select row(joined_at, left_at, role, tracking)::text from public.shift_crew where shift_id = pg_temp.s(1)),
  row(now() - interval '3 hours', null::timestamptz, 'driver', true)::text, 'the driver is on it since then');
insert into t values ('s1again', pg_temp.late(1, 1, 'D1', '3 hours'));
select is((select val ->> 'status' from t where key = 's1again'), 'already_started', 'sent again: the same shift');
select is((select count(*) from public.shift where started_by = 'b8100000-0000-4000-8000-0000000000d1'), 1::bigint, '… and only one');

select pg_temp.as_user('d2');
select throws_ok($$ select pg_temp.late(1, 1, 'D2', '1 hour') $$, '23505', 'shift ID already used', 'another person''s ID is refused');
select throws_ok(
  $$ select public.start_shift(pg_temp.v(1), pg_temp.dev('D2'), null, false, null, now()) $$, '22023', null, 'a time without an ID is refused');
select pg_temp.as_user('d3');
select throws_ok($$ select pg_temp.late(2, 1, 'D3', '1 hour') $$, '42501', null, 'only for a bus the driver may drive');
select throws_ok(
  $$ select public.start_shift(pg_temp.v(2), 'short', null, false, pg_temp.s(2), now()) $$, '22023', null, 'an invalid device ID');
set local role anon;
select set_config('request.jwt.claims', '{"role": "anon"}', true);
select throws_ok($$ select pg_temp.late(2, 1, 'X', '1 hour') $$, '42501', null, 'not without signing in');
set local role authenticated;

-- -----------------------------------------------------------------------------
-- Another driver has the bus: both stay
-- -----------------------------------------------------------------------------

select pg_temp.as_user('d2');
insert into t values ('s2', pg_temp.late(2, 1, 'D2', '2 hours'));
select is((select val ->> 'status' from t where key = 's2'), 'started', 'no question asked');
select is((select jsonb_path_query_array(val, '$.open_shifts[*].id') from t where key = 's2'),
  jsonb_build_array(pg_temp.s(1)), 'the answer names the other shift');
reset role;
select is((select count(*) from public.shift where vehicle_id = pg_temp.v(1) and ended_at is null), 2::bigint, 'both are open');
select is((select count(*) from public.shift_overlap), 1::bigint, 'one note is kept');
select throws_ok(
  $$ insert into public.shift (operator_id, vehicle_id, vehicle_name) values ('a8100000-0000-4000-8000-000000000001', pg_temp.v(2), 'V2'),
                                                                             ('a8100000-0000-4000-8000-000000000001', pg_temp.v(2), 'V2') $$,
  '23505', null, 'two shifts started online still cannot share a bus');
set local role authenticated;

select pg_temp.as_user('d2');
select is((select count(*) from public.shift_overlap_note), 0::bigint, 'drivers do not see the note');
select throws_ok($$ select public.resolve_shift_overlap((select id from public.shift_overlap)) $$, '42501', null, '… nor put it away');
select pg_temp.as_user('f1');
select is((select count(*) from public.shift_overlap_note), 0::bigint, 'nor does another operator');
select pg_temp.as_user('e1');
select results_eq(
  $$ select shift_id, other_shift_id, driver_user_id, other_driver_user_id, vehicle_name, overlap_from, overlap_to from public.shift_overlap_note $$,
  $$ values (pg_temp.s(2), pg_temp.s(1), 'b8100000-0000-4000-8000-0000000000d2'::uuid, 'b8100000-0000-4000-8000-0000000000d1'::uuid,
             'V1', now() - interval '2 hours', null::timestamptz) $$,
  'the office sees who and since when');

-- D1's own end arrives: it was before D2 started, so there is nothing to sort out.
select pg_temp.as_user('d1');
select is((public.end_shift(pg_temp.s(1), now() - interval '130 minutes')) ->> 'status', 'ended', 'D1''s end arrives');
select pg_temp.as_user('e1');
select is((select count(*) from public.shift_overlap_note), 0::bigint, 'no overlap left: the note goes by itself');
reset role;
update public.shift set ended_at = now() - interval '1 hour' where id = pg_temp.s(1);
set local role authenticated;
select is((select overlap_to from public.shift_overlap_note), now() - interval '1 hour', 'with an overlap it shows until when');
reset role;
update public.shift set ended_how = 'automatic' where id = pg_temp.s(1);
set local role authenticated;
select is((select count(*) from public.shift_overlap_note), 0::bigint, 'an earlier shift that ended by itself is no news');
reset role;
update public.shift set ended_how = 'by_hand' where id = pg_temp.s(1);
set local role authenticated;
select is(public.resolve_shift_overlap((select id from public.shift_overlap_note)) ->> 'status', 'resolved', 'an editor puts it away');
select is((select count(*) from public.shift_overlap_note), 0::bigint, '… and it is gone');
select throws_ok($$ insert into public.shift_overlap (operator_id, shift_id, other_shift_id)
  values ('a8100000-0000-4000-8000-000000000001', pg_temp.s(1), pg_temp.s(2)) $$, '42501', null, 'nobody writes notes directly');

-- The shift ended: sent again it is still the same one.
select pg_temp.as_user('d1');
select is((pg_temp.late(1, 1, 'D1', '3 hours')) -> 'shift' ->> 'ended_how', 'by_hand', 'sent again after the end: the ended shift, not a new one');

-- -----------------------------------------------------------------------------
-- Online starts while two shifts are open
-- -----------------------------------------------------------------------------

select is((pg_temp.late(3, 1, 'D1', '30 minutes')) ->> 'status', 'started', 'D1 is back on V1, without signal');
insert into t values ('online', public.start_shift(pg_temp.v(1), pg_temp.dev('D1')));
select is((select val -> 'shift' ->> 'id' from t where key = 'online'), pg_temp.s(3)::text, 'an online start finds the caller''s own shift');
select pg_temp.as_user('a1');
insert into t values ('conflict', public.start_shift(pg_temp.v(1), pg_temp.dev('OW')));
select is((select val ->> 'reason' from t where key = 'conflict'), 'vehicle_in_shift', 'someone else is asked');
select is((select jsonb_array_length(val -> 'open_shifts') from t where key = 'conflict'), 2, '… and told of both shifts');
insert into t values ('taken', public.start_shift(pg_temp.v(1), pg_temp.dev('OW'), null, true, pg_temp.s(4)));
select is((select val ->> 'status' from t where key = 'taken'), 'started', 'taking over works');
select is((select val -> 'shift' ->> 'id' from t where key = 'taken'), pg_temp.s(4)::text, 'an online start may bring its ID too');
select is((select val -> 'shift' -> 'started_offline' from t where key = 'taken'), 'false'::jsonb, '… and is not marked');
reset role;
select is((select array_agg(id) from public.shift where vehicle_id = pg_temp.v(1) and ended_at is null), array[pg_temp.s(4)], 'and ends both');
set local role authenticated;

-- -----------------------------------------------------------------------------
-- One phone is in one shift at a time
-- -----------------------------------------------------------------------------

select pg_temp.as_user('d2');
select is((pg_temp.late(10, 1, 'P', '5 hours')) ->> 'status', 'started', 'a phone in a shift since five hours');
insert into t values ('p2', pg_temp.late(11, 2, 'P', '4 hours'));
select is((select val -> 'shift' ->> 'takeover_of' from t where key = 'p2'), pg_temp.s(10)::text, 'the same phone starts on V2 an hour later');
reset role;
select is((select row(ended_at, ended_how)::text from public.shift where id = pg_temp.s(10)),
  row(now() - interval '4 hours', 'takeover')::text, 'the first shift ended then');
select is((select left_at from public.shift_crew where shift_id = pg_temp.s(10)), now() - interval '4 hours', '… and its crew left');
set local role authenticated;
insert into t values ('p0', pg_temp.late(12, 1, 'P', '6 hours'));
select is((select row((val -> 'shift' ->> 'ended_at')::timestamptz, val -> 'shift' ->> 'ended_how')::text from t where key = 'p0'),
  row(now() - interval '5 hours', 'automatic')::text, 'an earlier start that arrives last ends where the next began');
select is((public.end_shift(pg_temp.s(12), now() - interval '330 minutes')) -> 'shift' ->> 'ended_how', 'by_hand', '… until the driver''s own end arrives');

-- The time is kept between seven days ago and now; old plans and parked buses are no reason to lose a shift.
select is((select (pg_temp.late(13, 2, 'Q', '-1 hour') -> 'shift' ->> 'started_at')::timestamptz), now(), 'not in the future');
select is((select (pg_temp.late(14, 2, 'R', '30 days') -> 'shift' ->> 'started_at')::timestamptz), now() - interval '7 days', 'not more than seven days back');
reset role;
update public.vehicle set active = false where id = pg_temp.v(2);
set local role authenticated;
select is(public.start_shift(pg_temp.v(2), pg_temp.dev('S'), gen_random_uuid(), false, pg_temp.s(15), now()) -> 'shift' ->> 'planned_shift_id',
  null, 'an inactive bus and an unknown plan are accepted');
reset role;
update public.vehicle set active = true where id = pg_temp.v(2);
set local role authenticated;
select pg_temp.as_user('d1');
select is((pg_temp.late(16, 3, 'D1', '1 hour')) -> 'shift' ->> 'tracking_device_id', null, 'on a bus with its own tracker the phone does not track');
select pg_temp.as_user('f1');
reset role;
insert into public.tracking_device (device_id, operator_id) values (pg_temp.dev('OTHER'), 'a8100000-0000-4000-8000-000000000002');
set local role authenticated;
select pg_temp.as_user('d1');
select throws_ok($$ select pg_temp.late(17, 1, 'OTHER', '1 hour') $$, 'P0001', 'this device ID cannot be used for tracking', 'a phone of another operator');

-- A phone in another person's shift on a bus the caller may not drive: as online.
select is((pg_temp.late(40, 1, 'Z', '3 hours')) ->> 'status', 'started', 'D1 on V1');
select pg_temp.as_user('d3');
select throws_ok($$ select pg_temp.late(41, 2, 'Z', '1 hour') $$, '42501', 'not allowed to take over the shift this phone tracks in',
  'nobody ends a shift on a bus they may not drive');
reset role;
select is((select ended_at from public.shift where id = pg_temp.s(40)), null, '… and it stays open');
set local role authenticated;

-- -----------------------------------------------------------------------------
-- Checks
-- -----------------------------------------------------------------------------

reset role;
update public.shift_crew set left_at = greatest(joined_at, now()) where left_at is null and operator_id = 'a8100000-0000-4000-8000-000000000001';
update public.shift set ended_at = now(), ended_how = 'by_hand' where ended_at is null and operator_id = 'a8100000-0000-4000-8000-000000000001';
select pg_temp.as_user('a1');
select public.create_alcohol_check_template('a8100000-0000-4000-8000-000000000001');
create temp table c as select id from public.checklist where operator_id = 'a8100000-0000-4000-8000-000000000001' and moment = 'shift_start';
grant select on c to authenticated;
create function pg_temp.answers(p_ok boolean) returns jsonb language sql security definer as $$
  select jsonb_object_agg(i.id::text, case
           when i.key in ('alcohol_detected', 'no_alcohol') then case when p_ok then i.expected else to_jsonb(not (i.expected)::text::boolean) end
           when i.kind = 'yes_no' then coalesce(i.expected, 'true')
           when i.kind = 'number' then '0'::jsonb
           when i.kind = 'choice' then i.options -> 0 -> 'value'
           else '"ok"'::jsonb end)
    from public.checklist_item i where i.checklist_id = (select id from c)
$$;
create function pg_temp.check(p_shift uuid, p_client uuid, p_ago interval, p_ok boolean default true, p_vehicle integer default 1) returns jsonb language sql as $$
  select public.submit_checklist((select id from c), pg_temp.v(p_vehicle), pg_temp.answers(p_ok), p_shift, null, null, p_client, now() - p_ago)
$$;
grant execute on function pg_temp.answers(boolean), pg_temp.check(uuid, uuid, interval, boolean, integer) to authenticated;
select is((select count(*) from c), 1::bigint, 'fixture: one start checklist');
set local role authenticated;

select pg_temp.as_user('d1');
select is(public.start_shift(pg_temp.v(1), pg_temp.dev('D1')) ->> 'status', 'checklists_required', 'an online start asks for the check');
insert into t values ('c1', pg_temp.late(20, 1, 'K', '2 hours'));
select is((select val ->> 'status' from t where key = 'c1'), 'started', 'a start sent later does not');
select is((select val -> 'checklists' from t where key = 'c1'), (select jsonb_agg(id) from c), '… but says which checks are still to come');
insert into t values ('k1', pg_temp.check(pg_temp.s(20), 'a8130000-0000-4000-8000-000000000001', '125 minutes'));
select is((select row(checked_at, shift_id)::text from public.checklist_record where client_id = 'a8130000-0000-4000-8000-000000000001'),
  row(now() - interval '125 minutes', pg_temp.s(20))::text, 'the check keeps its time before the start');
select is((select pg_temp.check(pg_temp.s(20), 'a8130000-0000-4000-8000-000000000001', '125 minutes') ->> 'id'), (select val ->> 'id' from t where key = 'k1'), 'sent twice: one record');
insert into t values ('k2', pg_temp.check(pg_temp.s(20), 'a8130000-0000-4000-8000-000000000002', '10 hours'));
select is((select checked_at from public.checklist_record where client_id = 'a8130000-0000-4000-8000-000000000002'), now() - interval '3 hours', 'at most an hour before the start');

-- The end arrives first, then a start check: still taken.
select is(public.end_shift(pg_temp.s(20), now() - interval '20 minutes') ->> 'status', 'ended', 'the end');
select lives_ok($$ select pg_temp.check(pg_temp.s(20), 'a8130000-0000-4000-8000-000000000003', '121 minutes') $$, 'a start check after the end is taken');

-- A check made with signal just before counts for the later start; one made after it does not.
select pg_temp.as_user('d2');
reset role;
insert into public.checklist_record (operator_id, checklist_id, checklist_name, template, moment, vehicle_id, vehicle_name, user_id, answers, passed, blocking_failed, checked_at)
select 'a8100000-0000-4000-8000-000000000001', id, name, template, moment, pg_temp.v(1), 'V1', 'b8100000-0000-4000-8000-0000000000d2', '[]', true, false, now() - interval '100 minutes'
  from public.checklist where id = (select id from c);
set local role authenticated;
select is((pg_temp.late(21, 1, 'D2', '90 minutes')) -> 'checklists', '[]'::jsonb, 'the check ten minutes before the start counts');
select is((select shift_id from public.checklist_record where user_id = 'b8100000-0000-4000-8000-0000000000d2'), pg_temp.s(21), '… and belongs to the shift');

-- A failed check nobody has confirmed: recorded all the same, and said.
select pg_temp.as_user('d3');
select is((pg_temp.check(null, null, '0', false, 2)) ->> 'blocking_failed', 'true', 'fixture: D3 failed the check');
select is(jsonb_array_length((pg_temp.late(22, 2, 'D3', '0')) -> 'failed_checks'), 1, 'the answer names the failed check');

-- A normal shift's start checks keep the server's time.
select pg_temp.as_user('d1');
select lives_ok($$ select pg_temp.check(null, 'a8130000-0000-4000-8000-000000000009', '30 minutes', true, 2) $$, 'a check before an online start');
select ok((select checked_at > now() - interval '1 minute' from public.checklist_record where client_id = 'a8130000-0000-4000-8000-000000000009'), '… is dated now');

-- -----------------------------------------------------------------------------
-- Bus screens
-- -----------------------------------------------------------------------------

reset role;
insert into t select 'screen', public.attach_bus_screen('b8100000-0000-4000-8000-000000000051', pg_temp.v(1), null);
set local role authenticated;
select pg_temp.as_user('51');
insert into t values ('b1', public.bus_start_shift('b8100000-0000-4000-8000-0000000000d1', null, false, pg_temp.s(30), now() - interval '1 hour'));
select is((select val ->> 'status' from t where key = 'b1'), 'started', 'a bus screen sends a start later');
reset role;
select ok((select bus_screen and started_offline from public.shift where id = pg_temp.s(30)), 'marked as the screen''s');
set local role authenticated;
select is(public.bus_screen_status() -> 'open_shift' ->> 'id', pg_temp.s(30)::text, 'the screen shows its own shift, not D2''s older one');
select is((public.bus_start_shift('b8100000-0000-4000-8000-0000000000d1', null, false, pg_temp.s(30), now() - interval '1 hour')) ->> 'status',
  'already_started', 'sent again: the same shift');
select lives_ok(
  $$ select public.bus_submit_checklist('b8100000-0000-4000-8000-0000000000d1', (select id from c), pg_temp.answers(true), pg_temp.s(30), null,
       'a8130000-0000-4000-8000-000000000010', now() - interval '61 minutes') $$, 'its queued start check');
select is(public.bus_end_shift(pg_temp.s(30), now() - interval '5 minutes') ->> 'status', 'ended', 'its end');
select lives_ok(
  $$ select public.bus_submit_checklist('b8100000-0000-4000-8000-0000000000d1', (select id from c), pg_temp.answers(true), pg_temp.s(30), null,
       'a8130000-0000-4000-8000-000000000011', now() - interval '61 minutes') $$, 'a start check after the end, for a shift started without signal');
select throws_ok(
  $$ select public.bus_start_shift('b8100000-0000-4000-8000-0000000000e1', null, false, pg_temp.s(31), now()) $$, '42501', null,
  'not for someone who is not in the bus''s crew');

reset role;
insert into public.planned_shift (operator_id, service_date, user_id, vehicle_id, starts_at, ends_at) values
  ('a8100000-0000-4000-8000-000000000001', (now() at time zone 'Asia/Tokyo')::date + 7, 'b8100000-0000-4000-8000-0000000000e1', pg_temp.v(1),
   now() + interval '7 days', now() + interval '7 days 4 hours');
set local role authenticated;
select throws_ok(
  $$ select public.bus_start_shift('b8100000-0000-4000-8000-0000000000e1', null, false, pg_temp.s(32), now() + interval '7 days') $$, '42501', null,
  'nor with a time in the future for someone planned then');

select * from finish();
rollback;
