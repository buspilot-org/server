-- Ending a shift without signal (20270206100000_offline_shift_end.sql,
-- server#348): end_shift with the driver's end time, submit_checklist sent
-- again with the app's run ID, the time of a check sent later.
--
-- Fixture
--   operator S: owner OW, drivers D1 (V1), D2 (V2), A (assistant)
--   vehicles V1, V2 (sign-in); shifts started three hours ago
begin;
create extension if not exists pgtap with schema extensions;
select plan(31);

insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values
  ('b6800000-0000-4000-8000-0000000000a1', 'ow-ose@example.test', false, '{}'),
  ('b6800000-0000-4000-8000-0000000000d1', 'd1-ose@example.test', false, '{}'),
  ('b6800000-0000-4000-8000-0000000000d2', 'd2-ose@example.test', false, '{}'),
  ('b6800000-0000-4000-8000-0000000000c1', 'a-ose@example.test', false, '{}');
insert into public.operator (id, slug, name) values
  ('a6800000-0000-4000-8000-000000000001', 'offline-shift-end-test', '{"en": "S"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('a6800000-0000-4000-8000-000000000001', 'b6800000-0000-4000-8000-0000000000a1', 'owner'),
  ('a6800000-0000-4000-8000-000000000001', 'b6800000-0000-4000-8000-0000000000d1', 'driver'),
  ('a6800000-0000-4000-8000-000000000001', 'b6800000-0000-4000-8000-0000000000d2', 'driver'),
  ('a6800000-0000-4000-8000-000000000001', 'b6800000-0000-4000-8000-0000000000c1', 'driver');
insert into public.vehicle (id, operator_id, name, sign_in_required) values
  ('a6810000-0000-4000-8000-000000000001', 'a6800000-0000-4000-8000-000000000001', 'V1', true),
  ('a6810000-0000-4000-8000-000000000002', 'a6800000-0000-4000-8000-000000000001', 'V2', true);
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('a6800000-0000-4000-8000-000000000001', 'b6800000-0000-4000-8000-0000000000d1', 'a6810000-0000-4000-8000-000000000001'),
  ('a6800000-0000-4000-8000-000000000001', 'b6800000-0000-4000-8000-0000000000d2', 'a6810000-0000-4000-8000-000000000002');
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, tracking_device_id, started_by, started_at) values
  ('a6820000-0000-4000-8000-000000000001', 'a6800000-0000-4000-8000-000000000001', 'a6810000-0000-4000-8000-000000000001', 'V1',
   'PHONE-OSE-D1-00000', 'b6800000-0000-4000-8000-0000000000d1', now() - interval '10 days'),
  ('a6820000-0000-4000-8000-000000000002', 'a6800000-0000-4000-8000-000000000001', 'a6810000-0000-4000-8000-000000000002', 'V2',
   'PHONE-OSE-D2-00000', 'b6800000-0000-4000-8000-0000000000d2', now() - interval '3 hours');
insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking, joined_at) values
  ('a6800000-0000-4000-8000-000000000001', 'a6820000-0000-4000-8000-000000000001', 'b6800000-0000-4000-8000-0000000000d1', 'driver', true, now() - interval '10 days'),
  ('a6800000-0000-4000-8000-000000000001', 'a6820000-0000-4000-8000-000000000001', 'b6800000-0000-4000-8000-0000000000c1', 'assistant', false, now() - interval '2 hours'),
  ('a6800000-0000-4000-8000-000000000001', 'a6820000-0000-4000-8000-000000000002', 'b6800000-0000-4000-8000-0000000000d2', 'driver', true, now() - interval '3 hours');
select public.create_alcohol_check_template('a6800000-0000-4000-8000-000000000001');

create function pg_temp.end_list() returns uuid language sql as $$
  select id from public.checklist where operator_id = 'a6800000-0000-4000-8000-000000000001' and moment = 'shift_end'
$$;
create function pg_temp.answers(p_detected boolean) returns jsonb language sql as $$
  select jsonb_object_agg(i.id::text, case
           when i.key = 'alcohol_detected' then to_jsonb(p_detected)
           when i.kind = 'yes_no' then coalesce(i.expected, 'true')
           when i.kind = 'number' then '0'::jsonb
           when i.kind = 'choice' then i.options -> 0 -> 'value'
           else '"ok"'::jsonb end)
    from public.checklist_item i where i.checklist_id = pg_temp.end_list()
$$;
create function pg_temp.as_user(p_id text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_id, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.submit(p_client uuid, p_at timestamptz, p_detected boolean default false, p_shift uuid default 'a6820000-0000-4000-8000-000000000001')
returns jsonb language sql as $$
  select public.submit_checklist(pg_temp.end_list(), (select vehicle_id from public.shift where id = p_shift), pg_temp.answers(p_detected),
                                 p_shift, null, null, p_client, p_at)
$$;
grant execute on function pg_temp.end_list(), pg_temp.answers(boolean), pg_temp.as_user(text),
  pg_temp.submit(uuid, timestamptz, boolean, uuid) to authenticated;
create temporary table t (key text primary key, val jsonb);
grant all on t to authenticated;

-- -----------------------------------------------------------------------------
-- submit_checklist: the run's ID and time
-- -----------------------------------------------------------------------------

select pg_temp.as_user('b6800000-0000-4000-8000-0000000000d1');
set local role authenticated;

insert into t values ('r1', pg_temp.submit('a6830000-0000-4000-8000-000000000001', now() - interval '20 minutes'));
insert into t values ('r1again', pg_temp.submit('a6830000-0000-4000-8000-000000000001', now() - interval '20 minutes'));
select is((select val from t where key = 'r1again'), (select val from t where key = 'r1'),
  'a run sent again with its ID returns the first result');
insert into t values ('r2', pg_temp.submit('a6830000-0000-4000-8000-000000000002', null, true));
select is((select val ->> 'passed' from t where key = 'r2'), 'false', 'a failing run …');
select is(pg_temp.submit('a6830000-0000-4000-8000-000000000002', null, false), (select val from t where key = 'r2'),
  '… sent again (with other answers) keeps its first result, failed items included');

reset role;
select is((select count(*)::int from public.checklist_record where shift_id = 'a6820000-0000-4000-8000-000000000001'), 2,
  'two runs recorded, not four');
select is((select checked_at from public.checklist_record where client_id = 'a6830000-0000-4000-8000-000000000001'),
  now() - interval '20 minutes', 'the time of the check is the phone''s');

select pg_temp.as_user('b6800000-0000-4000-8000-0000000000d1');
set local role authenticated;
insert into t values ('future', pg_temp.submit(null, now() + interval '2 hours'));
insert into t values ('old', pg_temp.submit(null, now() - interval '3 days'));
insert into t values ('plain', pg_temp.submit(null, null));
reset role;
select ok((select checked_at <= clock_timestamp() and checked_at >= now()
             from public.checklist_record where id = (select (val ->> 'id')::uuid from t where key = 'future')),
  'a time in the future is now');
select ok((select checked_at between now() - interval '24 hours 1 minute' and now() - interval '23 hours'
             from public.checklist_record where id = (select (val ->> 'id')::uuid from t where key = 'old')),
  'a time more than a day ago is a day ago');
select ok((select checked_at >= now() from public.checklist_record where id = (select (val ->> 'id')::uuid from t where key = 'plain')),
  'without a time: now');

select pg_temp.as_user('b6800000-0000-4000-8000-0000000000d2');
set local role authenticated;
select throws_ok(
  $$select pg_temp.submit('a6830000-0000-4000-8000-000000000001', null, false, 'a6820000-0000-4000-8000-000000000002')$$,
  '23505', null, 'another person''s run ID is refused');

-- -----------------------------------------------------------------------------
-- end_shift: the driver's end time
-- -----------------------------------------------------------------------------

select pg_temp.as_user('b6800000-0000-4000-8000-0000000000c1');
select is(public.end_shift('a6820000-0000-4000-8000-000000000001', now() - interval '3 hours') ->> 'status', 'left',
  'the assistant leaves, at a time before they joined …');
reset role;
select is((select left_at from public.shift_crew where user_id = 'b6800000-0000-4000-8000-0000000000c1'),
  now() - interval '2 hours', '… kept at when they joined');

select pg_temp.as_user('b6800000-0000-4000-8000-0000000000d1');
set local role authenticated;
select is(public.end_shift('a6820000-0000-4000-8000-000000000001', now() - interval '40 minutes') ->> 'status', 'ended',
  'the driver ends the shift, sent later');
reset role;
select is(
  (select array[s.ended_at, c.left_at] from public.shift s join public.shift_crew c on c.shift_id = s.id
    where s.id = 'a6820000-0000-4000-8000-000000000001' and c.user_id = 'b6800000-0000-4000-8000-0000000000d1'),
  array[now() - interval '40 minutes', now() - interval '40 minutes'],
  'the shift and the driver end at the driver''s time');
select is((select ended_how::text from public.shift where id = 'a6820000-0000-4000-8000-000000000001'), 'by_hand', 'by hand');
select is((select left_at from public.shift_crew where user_id = 'b6800000-0000-4000-8000-0000000000c1'),
  now() - interval '2 hours', 'the assistant who had left keeps their time');

select pg_temp.as_user('b6800000-0000-4000-8000-0000000000d1');
set local role authenticated;
select is(public.end_shift('a6820000-0000-4000-8000-000000000001', now() - interval '10 minutes') ->> 'status', 'already_ended',
  'sent again: already ended');
reset role;
select is((select ended_at from public.shift where id = 'a6820000-0000-4000-8000-000000000001'),
  now() - interval '40 minutes', '… and the end time stays');

select pg_temp.as_user('b6800000-0000-4000-8000-0000000000d2');
set local role authenticated;
select lives_ok($$select public.end_shift('a6820000-0000-4000-8000-000000000002', now() - interval '5 hours')$$,
  'an end before the start …');
reset role;
select is((select ended_at from public.shift where id = 'a6820000-0000-4000-8000-000000000002'),
  now() - interval '3 hours', '… is kept at the start');

-- -----------------------------------------------------------------------------
-- Review fixes: automatic end, shift-start runs, a reused ID, old callers
-- -----------------------------------------------------------------------------

-- The engine ended V2's shift for lack of positions; the driver's earlier end arrives later.
update public.shift set ended_at = now() - interval '10 minutes', ended_how = 'automatic', ended_by = null
 where id = 'a6820000-0000-4000-8000-000000000002';
update public.shift_crew set left_at = now() - interval '10 minutes' where shift_id = 'a6820000-0000-4000-8000-000000000002';
select pg_temp.as_user('b6800000-0000-4000-8000-0000000000d2');
set local role authenticated;
select is(public.end_shift('a6820000-0000-4000-8000-000000000002', now() - interval '2 hours') ->> 'status', 'ended',
  'a driver''s end sent after an automatic end …');
reset role;
select is(
  (select array[s.ended_at::text, s.ended_how::text, c.left_at::text] from public.shift s join public.shift_crew c on c.shift_id = s.id
    where s.id = 'a6820000-0000-4000-8000-000000000002'),
  array[(now() - interval '2 hours')::text, 'by_hand', (now() - interval '2 hours')::text],
  '… moves the end back to the driver''s time, by hand');
select pg_temp.as_user('b6800000-0000-4000-8000-0000000000d2');
set local role authenticated;
select is(public.end_shift('a6820000-0000-4000-8000-000000000002', now() - interval '1 hour') ->> 'status', 'already_ended',
  'a later time does not move a hand end');

select pg_temp.as_user('b6800000-0000-4000-8000-0000000000d1');
select throws_ok(
  $$select pg_temp.submit('a6830000-0000-4000-8000-000000000001', null, false, 'a6820000-0000-4000-8000-000000000002')$$,
  '23505', null, 'the same ID for another shift is refused');

reset role;
insert into t select 'start', public.submit_checklist(
  (select id from public.checklist where operator_id = 'a6800000-0000-4000-8000-000000000001' and moment = 'shift_start'),
  'a6810000-0000-4000-8000-000000000001',
  (select jsonb_object_agg(i.id::text, case when i.kind = 'yes_no' then coalesce(i.expected, 'true') when i.kind = 'number' then '0'::jsonb
                                            when i.kind = 'choice' then i.options -> 0 -> 'value' else '"ok"'::jsonb end)
     from public.checklist_item i join public.checklist c on c.id = i.checklist_id
    where c.operator_id = 'a6800000-0000-4000-8000-000000000001' and c.moment = 'shift_start'),
  null, null, null, 'a6830000-0000-4000-8000-000000000009', now() - interval '5 hours')
  where set_config('request.jwt.claims', '{"sub": "b6800000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true) is not null;
select ok((select checked_at >= now() from public.checklist_record where client_id = 'a6830000-0000-4000-8000-000000000009'),
  'a shift-start check is always now (the alcohol block counts from it)');

select pg_temp.as_user('b6800000-0000-4000-8000-0000000000d1');
set local role authenticated;
select lives_ok(
  $$select public.submit_checklist(pg_temp.end_list(), 'a6810000-0000-4000-8000-000000000001', pg_temp.answers(false), 'a6820000-0000-4000-8000-000000000001', null, null)$$,
  'old callers: submit_checklist with six arguments');
select lives_ok($$select public.end_shift('a6820000-0000-4000-8000-000000000001')$$, 'old callers: end_shift with one');
reset role;
select is((select count(*)::int from pg_proc where proname in ('end_shift', 'submit_checklist', 'bus_end_shift', 'bus_submit_checklist')
             and pronamespace = 'public'::regnamespace), 4, 'one version of each function');

-- server#350: a run queued on the phone keeps its time for up to 7 days.
select pg_temp.as_user('b6800000-0000-4000-8000-0000000000d1');
set local role authenticated;
insert into t values ('wait3', pg_temp.submit('a6830000-0000-4000-8000-000000000031', now() - interval '3 days'));
insert into t values ('wait10', pg_temp.submit('a6830000-0000-4000-8000-000000000032', now() - interval '10 days'));
insert into t values ('noid3', pg_temp.submit(null, now() - interval '3 days'));
select pg_temp.as_user('b6800000-0000-4000-8000-0000000000d2');
insert into t values ('wait3b', pg_temp.submit('a6830000-0000-4000-8000-000000000033', now() - interval '3 days', false, 'a6820000-0000-4000-8000-000000000002'));
reset role;
select is((select checked_at from public.checklist_record where client_id = 'a6830000-0000-4000-8000-000000000031'),
  now() - interval '3 days', 'a queued run three days old keeps its time');
select ok((select checked_at between now() - interval '7 days 1 minute' and now() - interval '6 days 23 hours'
             from public.checklist_record where client_id = 'a6830000-0000-4000-8000-000000000032'),
  'one older than 7 days is 7 days ago');
select ok((select checked_at between now() - interval '24 hours 1 minute' and now() - interval '23 hours'
             from public.checklist_record where id = (select (val ->> 'id')::uuid from t where key = 'noid3')),
  'without an ID: a day at most, as before');
select is((select checked_at from public.checklist_record where client_id = 'a6830000-0000-4000-8000-000000000033'),
  (select started_at from public.shift where id = 'a6820000-0000-4000-8000-000000000002'),
  '… and never before the shift it names started');

select * from finish();
rollback;
