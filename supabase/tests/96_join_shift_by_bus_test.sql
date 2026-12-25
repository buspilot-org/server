-- Joining a shift by its bus (20270312100000_join_shift_by_bus.sql, server#35).
--
-- Fixture
--   operator J: owner OW, editor ED, drivers D1 ("Tanaka", drives V1),
--   A (assistant, drives nothing), B (assistant)
--   operator O: driver X; support agent SU (with a grant); rider R; bus screen BS of V1
--   shifts of J: V1 (D1, tracks), V2 (ED), V3 ended
begin;
create extension if not exists pgtap with schema extensions;
select plan(85);

create function pg_temp.u(p text) returns uuid language sql immutable as $$ select ('b9600000-0000-4000-8000-0000000000' || p)::uuid $$;
create function pg_temp.s(n integer) returns uuid language sql immutable as $$ select ('a9620000-0000-4000-8000-00000000000' || n)::uuid $$;
create function pg_temp.v(n integer) returns uuid language sql immutable as $$ select ('a9610000-0000-4000-8000-00000000000' || n)::uuid $$;
create function pg_temp.op(n integer) returns uuid language sql immutable as $$ select ('a9600000-0000-4000-8000-00000000000' || n)::uuid $$;
create function pg_temp.as_user(p text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(p), 'role', 'authenticated')::text, true)
$$;

insert into auth.users (id, email, is_anonymous)
select pg_temp.u(x), x || '-jsb@example.test', false from unnest(array['a1', 'e1', 'd1', 'c1', 'c2', 'd9', '51', 'b5']) x;
insert into auth.users (id, is_anonymous) values (pg_temp.u('f1'), true);
insert into public.operator (id, slug, name) values
  (pg_temp.op(1), 'join-by-bus', '{"en": "J"}'), (pg_temp.op(2), 'join-by-bus-other', '{"en": "O"}');
insert into private.bus_account (user_id) values (pg_temp.u('b5'));
insert into public.staff_role (operator_id, user_id, role) values
  (pg_temp.op(1), pg_temp.u('a1'), 'owner'), (pg_temp.op(1), pg_temp.u('e1'), 'editor'),
  (pg_temp.op(1), pg_temp.u('d1'), 'driver'), (pg_temp.op(1), pg_temp.u('c1'), 'driver'),
  (pg_temp.op(1), pg_temp.u('c2'), 'driver'), (pg_temp.op(1), pg_temp.u('b5'), 'driver'),
  (pg_temp.op(2), pg_temp.u('d9'), 'driver');
insert into public.staff_profile (user_id, display_name) values
  (pg_temp.u('d1'), 'Tanaka'), (pg_temp.u('c1'), 'Sato');
insert into private.support_agent (user_id) values (pg_temp.u('51'));
insert into public.support_access (operator_id, valid_until) values (pg_temp.op(1), now() + interval '1 day');
insert into public.vehicle (id, operator_id, name) values
  (pg_temp.v(1), pg_temp.op(1), 'Bus 1'), (pg_temp.v(2), pg_temp.op(1), 'Bus 2'),
  (pg_temp.v(3), pg_temp.op(1), 'Bus 3'), (pg_temp.v(4), pg_temp.op(2), 'Other bus');
insert into public.bus_screen (user_id, operator_id, vehicle_id, device_id) values
  (pg_temp.u('b5'), pg_temp.op(1), pg_temp.v(1), 'bps-00000000000000000000000000009600');
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, tracking_device_id, started_by, started_at, ended_at, ended_how) values
  (pg_temp.s(1), pg_temp.op(1), pg_temp.v(1), 'Bus 1', 'PHONE-JSB-0001-0000', pg_temp.u('d1'), now() - interval '2 hours', null, null),
  (pg_temp.s(2), pg_temp.op(1), pg_temp.v(2), 'Bus 2', null, pg_temp.u('e1'), now() - interval '1 hour', null, null),
  (pg_temp.s(3), pg_temp.op(1), pg_temp.v(3), 'Bus 3', null, pg_temp.u('d1'), now() - interval '9 hours', now() - interval '5 hours', 'by_hand'),
  (pg_temp.s(4), pg_temp.op(2), pg_temp.v(4), 'Other bus', null, pg_temp.u('d9'), now() - interval '1 hour', null, null);
insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking, joined_at, left_at) values
  (pg_temp.op(1), pg_temp.s(1), pg_temp.u('d1'), 'driver', true, now() - interval '2 hours', null),
  (pg_temp.op(1), pg_temp.s(2), pg_temp.u('e1'), 'driver', false, now() - interval '1 hour', null),
  (pg_temp.op(1), pg_temp.s(3), pg_temp.u('d1'), 'driver', false, now() - interval '9 hours', now() - interval '5 hours'),
  (pg_temp.op(2), pg_temp.s(4), pg_temp.u('d9'), 'driver', false, now() - interval '1 hour', null);
insert into public.shift_note (id, operator_id, shift_id, user_id, body, written_at) values
  (gen_random_uuid(), pg_temp.op(1), pg_temp.s(1), pg_temp.u('d1'), 'a note', now());

create function pg_temp.crew(p_shift integer, p_user text) returns text language sql security definer as $$
  select role || case when left_at is null then ' on' else ' left' end || case when removed_at is null then '' else ' removed' end
    from public.shift_crew where shift_id = pg_temp.s(p_shift) and user_id = pg_temp.u(p_user)
$$;
create function pg_temp.open(p_shift integer) returns boolean language sql security definer as $$
  select ended_at is null from public.shift where id = pg_temp.s(p_shift)
$$;
create temporary table k (key text primary key, code uuid);
grant all on k to authenticated;
-- The bodies of the notes on shift 1 the caller reads.
create function pg_temp.notes() returns text[] language sql as $$ select array_agg(body order by body) from public.shift_note where shift_id = pg_temp.s(1) $$;
grant execute on all functions in schema pg_temp to authenticated, anon;

-- The list ---------------------------------------------------------------------
set local role authenticated;
select pg_temp.as_user('c1');
select results_eq(
  $$ select * from public.shifts_to_join(pg_temp.op(1)) $$,
  $$ values (pg_temp.s(1), 'Bus 1', 'Tanaka'), (pg_temp.s(2), 'Bus 2', null::text) $$,
  'staff see the running shifts: bus and driver''s name; an ended one is not there');
select is((select array_agg(k order by k) from public.shifts_to_join(pg_temp.op(1)) j, jsonb_object_keys(to_jsonb(j)) k where j.vehicle_name = 'Bus 1'),
  array['driver_name', 'shift_id', 'vehicle_name'], '… and nothing else');
select is((select count(*)::integer from public.shift), 0, 'the shift table itself stays closed');
select throws_ok($$ select * from public.shifts_to_join(pg_temp.op(2)) $$, '42501', null, 'not of another operator');
select throws_ok($$ select * from public.shifts_to_join(null) $$, '42501', null, 'nor of none');
select pg_temp.as_user('d9');
select throws_ok($$ select * from public.shifts_to_join(pg_temp.op(1)) $$, '42501', null, 'another operator''s driver does not see them');
select pg_temp.as_user('f1');
select throws_ok($$ select * from public.shifts_to_join(pg_temp.op(1)) $$, '42501', null, 'a rider does not');
select pg_temp.as_user('b5');
select throws_ok($$ select * from public.shifts_to_join(pg_temp.op(1)) $$, '42501', null, 'a bus screen does not');
select pg_temp.as_user('51');
select throws_ok($$ select * from public.shifts_to_join(pg_temp.op(1)) $$, '42501', null, 'support does not, also with a grant');
reset role;
set local role anon;
select throws_ok($$ select * from public.shifts_to_join(pg_temp.op(1)) $$, '42501', null, 'nobody without a sign-in');
select throws_ok($$ select public.join_shift(pg_temp.s(1)) $$, '42501', null, '… joins either');
select throws_ok($$ select public.shift_join_code(pg_temp.s(1)) $$, '42501', null, '… nor gets a code');
reset role;
set local role authenticated;

-- Joining ----------------------------------------------------------------------
select pg_temp.as_user('c1');
select is(public.join_shift(pg_temp.s(1)) ->> 'status', 'joined', 'an assistant who drives no bus joins');
select is(pg_temp.crew(1, 'c1'), 'assistant on', '… as assistant');
select is(public.join_shift(pg_temp.s(1)) ->> 'status', 'joined', 'sent again: the same');
select throws_ok($$ select public.join_shift(pg_temp.s(3)) $$, 'P0001', 'the shift has ended', 'not an ended shift');
select throws_ok($$ select public.join_shift(pg_temp.s(4)) $$, '42501', null, 'not another operator''s shift');
select throws_ok($$ select public.join_shift(gen_random_uuid()) $$, '42501', null, 'an unknown one answers the same');
select pg_temp.as_user('b5');
select throws_ok($$ select public.join_shift(pg_temp.s(1)) $$, '42501', null, 'a bus screen cannot join');
select pg_temp.as_user('51');
select throws_ok($$ select public.join_shift(pg_temp.s(1)) $$, '42501', null, 'support cannot join');
select pg_temp.as_user('d1');
select public.join_shift(pg_temp.s(1));
select is(pg_temp.crew(1, 'd1'), 'driver on', 'the driver who picks their own bus stays the driver');

-- An assistant cannot act as the driver -------------------------------------------
select pg_temp.as_user('c1');
select throws_ok($$ select public.change_shift_vehicle(pg_temp.s(1), pg_temp.v(2)) $$, '42501', null, 'an assistant does not change the bus');
select throws_ok($$ select * from public.shift_assistants(pg_temp.s(1)) $$, '42501', null, 'nor see who else rides along');
select throws_ok($$ select public.remove_shift_assistant(pg_temp.s(1), pg_temp.u('c1')) $$, '42501', null, 'nor take anyone off');
select is(public.end_shift(pg_temp.s(1)) ->> 'status', 'left', 'an assistant leaves');
select ok(pg_temp.open(1), '… and the driver''s shift goes on');
select is(public.join_shift(pg_temp.s(1)) ->> 'status', 'joined', 'who left by themselves can pick the bus again');

select pg_temp.as_user('a1');
select public.join_shift(pg_temp.s(1));
select is(public.end_shift(pg_temp.s(1)) ->> 'status', 'left', 'an owner who rides along leaves, too');
select is(public.end_shift(pg_temp.s(1)) ->> 'status', 'left', '… also when sent again');
select ok(pg_temp.open(1), '… and the driver''s shift goes on');
select is(pg_temp.crew(1, 'd1'), 'driver on', '… with its driver');

-- The driver's view ------------------------------------------------------------
select pg_temp.as_user('c2');
select public.join_shift(pg_temp.s(1));
select pg_temp.as_user('d1');
select results_eq(
  $$ select user_id, name from public.shift_assistants(pg_temp.s(1)) order by name nulls last $$,
  $$ values (pg_temp.u('c1'), 'Sato'), (pg_temp.u('c2'), null::text) $$,
  'the driver sees who rides along, not who left');
select throws_ok($$ select * from public.shift_assistants(pg_temp.s(2)) $$, '42501', null, 'not on another driver''s shift');
select throws_ok($$ select * from public.shift_assistants(pg_temp.s(3)) $$, '42501', null, 'nor on an ended one');
select is(public.remove_shift_assistant(pg_temp.s(1), pg_temp.u('d1')) ->> 'status', 'not_on_shift', 'the driver cannot be taken off');
select is(pg_temp.crew(1, 'd1'), 'driver on', '… and stays');
insert into k values ('first', public.shift_join_code(pg_temp.s(1)));
select is(public.remove_shift_assistant(pg_temp.s(1), pg_temp.u('c1')) ->> 'status', 'removed', 'the driver takes an assistant off');
select is(public.remove_shift_assistant(pg_temp.s(1), pg_temp.u('c1')) ->> 'status', 'not_on_shift', '… sent again');

select pg_temp.as_user('c1');
select is(pg_temp.crew(1, 'c1'), 'assistant left removed', 'they are off the shift');
select is((select count(*)::integer from public.shift where id = pg_temp.s(1)), 0, '… do not read it any more');
select is((select count(*)::integer from public.shift_note where shift_id = pg_temp.s(1)), 0, '… nor its notes');
select is((select array_agg(vehicle_name) from public.shifts_to_join(pg_temp.op(1))), array['Bus 2'], '… and do not find it in the list');
select throws_ok($$ select public.join_shift(pg_temp.s(1)) $$, '42501', null, '… nor join it from the list');
select is(public.end_shift(pg_temp.s(1)), '{"status": "left", "shift": null}'::jsonb, 'a leave that waited on the phone is fine, and tells nothing of the shift');
select throws_ok($$ select public.add_shift_note(gen_random_uuid(), pg_temp.s(1), 'late') $$, '42501', null, 'they add no note to it either');
select throws_ok($$ select public.join_shift(pg_temp.s(1), (select code from k where key = 'first')) $$, '22023', null, '… nor with the code from before');
select pg_temp.as_user('d1');
insert into k values ('second', public.shift_join_code(pg_temp.s(1)));
select pg_temp.as_user('c1');
select is(public.join_shift(pg_temp.s(1), (select code from k where key = 'second')) ->> 'status', 'joined', 'the driver''s code lets them back');
select is(pg_temp.crew(1, 'c1'), 'assistant on', '… as before');

-- Notes and the code -------------------------------------------------------------
select pg_temp.as_user('c2');
select is(pg_temp.notes(), null, 'who joined by the bus does not read the driver''s note');
select is(public.add_shift_note(gen_random_uuid(), pg_temp.s(1), 'mine') ->> 'status', 'saved', '… may write one');
select is(pg_temp.notes(), array['mine'], '… and reads their own');
select throws_ok($$ select public.shift_join_code(pg_temp.s(1)) $$, '42501', null, 'an assistant does not get the code');
select throws_ok($$ select code from private.shift_join_code $$, '42501', null, '… nor reads its table');
select throws_ok($$ select public.join_shift(pg_temp.s(1), gen_random_uuid()) $$, '22023', null, 'a made-up code is refused');
select throws_ok($$ select public.join_shift(pg_temp.s(1), pg_temp.s(1)) $$, '22023', null, 'the shift''s ID is no code');
select pg_temp.as_user('d1');
insert into k values ('new', public.shift_join_code(pg_temp.s(1)));
select is(public.shift_join_code(pg_temp.s(1)), (select code from k where key = 'new'), 'the driver gets the same code again');
select isnt((select code from k where key = 'new'), (select code from k where key = 'first'), '… but another one than before the removal');
select is(pg_temp.notes(), array['a note', 'mine'], 'the driver reads all notes');
select pg_temp.as_user('b5');
select is(public.bus_shift_join_code(pg_temp.s(1)), (select code from k where key = 'new'), 'the bus screen shows the same code');
select throws_ok($$ select public.bus_shift_join_code(pg_temp.s(2)) $$, '42501', null, '… only for its bus');
select throws_ok($$ select public.shift_join_code(pg_temp.s(1)) $$, '42501', null, '… and only that way');
select pg_temp.as_user('d1');
select throws_ok($$ select public.bus_shift_join_code(pg_temp.s(1)) $$, '42501', null, 'a person is no bus screen');
select throws_ok($$ select public.shift_join_code(pg_temp.s(2)) $$, '42501', null, 'no code of another driver''s shift');
select throws_ok($$ select public.shift_join_code(pg_temp.s(3)) $$, '42501', null, 'nor of an ended one');
select pg_temp.as_user('c2');
select throws_ok($$ select public.join_shift(pg_temp.s(2), (select code from k where key = 'new')) $$, '22023', null, 'the code is for its own shift only');
select is(public.join_shift(pg_temp.s(1), (select code from k where key = 'new')) ->> 'status', 'joined', 'the code works on top of the bus');
select is(pg_temp.notes(), array['a note', 'mine'], '… and opens the shift''s notes');
select public.join_shift(pg_temp.s(1));
select is(pg_temp.notes(), array['a note', 'mine'], '… also after picking the bus again');

-- An automatic end: an owner who rode along does not move it --------------------
reset role;
update public.shift set ended_at = now() - interval '10 minutes', ended_how = 'automatic' where id = pg_temp.s(1);
update public.shift_crew set left_at = greatest(joined_at, now() - interval '10 minutes') where shift_id = pg_temp.s(1) and left_at is null;
set local role authenticated;
select pg_temp.as_user('a1');
select is(public.end_shift(pg_temp.s(1), now() - interval '30 minutes') ->> 'status', 'already_ended', 'an owner who rode along does not move an automatic end');
select pg_temp.as_user('e1');
select is(public.end_shift(pg_temp.s(1), now() - interval '30 minutes') ->> 'status', 'ended', 'an editor who did not, still may');

-- Joined by the bus and left at once: nothing stays open, and the driver may
-- still take them off ------------------------------------------------------------
select pg_temp.as_user('c1');
select public.join_shift(pg_temp.s(2));
select is((select count(*)::integer from public.shift where id = pg_temp.s(2)), 1, 'who rides along reads the shift');
select is(public.end_shift(pg_temp.s(2)), '{"status": "left", "shift": null}'::jsonb, 'who joined by the bus leaves');
select is((select count(*)::integer from public.shift where id = pg_temp.s(2)), 0, '… and reads the shift no longer');
select pg_temp.as_user('e1');
select is((select count(*)::integer from public.shift_assistants(pg_temp.s(2))), 0, 'the driver does not see them any more');
insert into k values ('two', public.shift_join_code(pg_temp.s(2)));
select is(public.remove_shift_assistant(pg_temp.s(2), pg_temp.u('c1')) ->> 'status', 'removed', 'a removal that crossed the leave counts');
select isnt(public.shift_join_code(pg_temp.s(2)), (select code from k where key = 'two'), '… and makes a new code');
select pg_temp.as_user('c1');
select throws_ok($$ select public.join_shift(pg_temp.s(2)) $$, '42501', null, '… so they need it to come back');
-- With the code, reading goes on after leaving, as before.
select pg_temp.as_user('e1');
insert into k values ('two-new', public.shift_join_code(pg_temp.s(2)));
select pg_temp.as_user('c1');
select public.join_shift(pg_temp.s(2), (select code from k where key = 'two-new'));
select is(public.end_shift(pg_temp.s(2)) #>> '{shift,vehicle_name}', 'Bus 2', 'who joined with the code leaves and still reads the shift');
-- Rode along by the bus until the end: the shift stays readable.
select pg_temp.as_user('c2');
select public.join_shift(pg_temp.s(2));
select pg_temp.as_user('e1');
select is(public.end_shift(pg_temp.s(2)) ->> 'status', 'ended', 'the driver ends the shift');
select pg_temp.as_user('c2');
select is((select count(*)::integer from public.shift where id = pg_temp.s(2)), 1, 'who rode along until the end still reads it');
select is(public.add_shift_note(gen_random_uuid(), pg_temp.s(2), 'after') ->> 'status', 'saved', '… and may still add a note');

-- The times moving afterwards change nothing about who reads the shift ----------
reset role;
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_by, started_at) values
  (pg_temp.s(5), pg_temp.op(1), pg_temp.v(3), 'Bus 3', pg_temp.u('d1'), now() - interval '3 hours');
insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking, joined_at) values
  (pg_temp.op(1), pg_temp.s(5), pg_temp.u('d1'), 'driver', false, now() - interval '3 hours');
set local role authenticated;
select pg_temp.as_user('c1');
select public.join_shift(pg_temp.s(5));
select public.end_shift(pg_temp.s(5));
select pg_temp.as_user('c2');
select public.join_shift(pg_temp.s(5));
select pg_temp.as_user('d1');
select is(public.end_shift(pg_temp.s(5), now() - interval '1 hour') ->> 'status', 'ended', 'the driver''s end arrives late, with an earlier time');
select pg_temp.as_user('c1');
select is((select count(*)::integer from public.shift where id = pg_temp.s(5)), 0, 'who left before does not read the shift again');
select is(public.add_shift_note(gen_random_uuid(), pg_temp.s(5), 'waited') ->> 'status', 'saved', '… but a note that waited on their phone is still taken');
reset role;
update public.shift_crew set left_at = joined_at where shift_id = pg_temp.s(5) and user_id = pg_temp.u('c2');
update public.shift set ended_at = now() + interval '1 hour' where id = pg_temp.s(5);
set local role authenticated;
select pg_temp.as_user('c2');
select is((select count(*)::integer from public.shift where id = pg_temp.s(5)), 1, 'who stayed until the end reads it, also when the end moved later');

select * from finish();
rollback;
