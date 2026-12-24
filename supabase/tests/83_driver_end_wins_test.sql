-- The driver's own end replaces an automatic one, earlier or later
-- (20270224120000_driver_end_wins.sql).
begin;
create extension if not exists pgtap with schema extensions;
select plan(25);

insert into auth.users (id, email, is_anonymous) values
  ('b8300000-0000-4000-8000-0000000000a1', 'ow-dew@example.test', false),
  ('b8300000-0000-4000-8000-0000000000d1', 'd1-dew@example.test', false),
  ('b8300000-0000-4000-8000-0000000000d2', 'd2-dew@example.test', false);
insert into public.operator (id, slug, name) values ('a8300000-0000-4000-8000-000000000001', 'driver-end-test', '{"en": "A"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('a8300000-0000-4000-8000-000000000001', 'b8300000-0000-4000-8000-0000000000a1', 'owner'),
  ('a8300000-0000-4000-8000-000000000001', 'b8300000-0000-4000-8000-0000000000d1', 'driver'),
  ('a8300000-0000-4000-8000-000000000001', 'b8300000-0000-4000-8000-0000000000d2', 'driver');
insert into public.vehicle (id, operator_id, name) values
  ('a8310000-0000-4000-8000-000000000001', 'a8300000-0000-4000-8000-000000000001', 'V1');

create function pg_temp.s(n integer) returns uuid language sql as $$ select ('a8320000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid $$;
-- Shift n of driver p_who (d1, d2), started and ended by the engine that long ago; the other one is its assistant, gone an hour before.
create function pg_temp.auto(n integer, p_who text, p_phone text, p_start interval, p_end interval) returns void language sql as $$
  insert into public.shift (id, operator_id, vehicle_id, vehicle_name, tracking_device_id, started_by, started_at, ended_at, ended_how)
  values (pg_temp.s(n), 'a8300000-0000-4000-8000-000000000001', 'a8310000-0000-4000-8000-000000000001', 'V1', 'PHONE-DEW-' || p_phone || '-0000',
          ('b8300000-0000-4000-8000-0000000000' || p_who)::uuid, now() - p_start, now() - p_end, 'automatic');
  insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking, joined_at, left_at) values
    ('a8300000-0000-4000-8000-000000000001', pg_temp.s(n), ('b8300000-0000-4000-8000-0000000000' || p_who)::uuid, 'driver', true, now() - p_start, now() - p_end),
    ('a8300000-0000-4000-8000-000000000001', pg_temp.s(n), ('b8300000-0000-4000-8000-0000000000' || case p_who when 'd1' then 'd2' else 'd1' end)::uuid,
     'assistant', false, now() - p_start, now() - p_end - interval '1 hour')
$$;
create function pg_temp.as_user(p text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', 'b8300000-0000-4000-8000-0000000000' || p, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.end_of(n integer) returns text language sql security definer as $$
  select ended_how || ' ' || (extract(epoch from now() - ended_at) / 60)::integer from public.shift where id = pg_temp.s(n)
$$;
select pg_temp.auto(1, 'd1', 'A', '10 hours', '5 hours'), pg_temp.auto(2, 'd1', 'B', '40 hours', '30 hours'),
       pg_temp.auto(3, 'd2', 'C', '20 hours', '15 hours'), pg_temp.auto(4, 'd2', 'C', '12 hours', '11 hours'),
       pg_temp.auto(5, 'd2', 'D', '9 hours', '8 hours'), pg_temp.auto(6, 'd2', 'E', '7 hours', '6 hours'),
       pg_temp.auto(7, 'd1', 'F', '50 hours', '48 hours'), pg_temp.auto(8, 'd2', 'G', '47 hours', '43 hours');
-- 9: forgotten overnight, the next shift 13 hours after its start. 11: the next shift began on another phone before the automatic end.
select pg_temp.auto(9, 'd1', 'H', '100 hours', '96 hours'), pg_temp.auto(10, 'd1', 'H', '87 hours', '86 hours'),
       pg_temp.auto(11, 'd2', 'I', '79 hours', '75 hours'), pg_temp.auto(12, 'd2', 'J', '77 hours', '76 hours'),
       pg_temp.auto(13, 'd1', 'K', '70 hours', '68 hours'), pg_temp.auto(14, 'd2', 'L', '67 hours', '66 hours');
update public.shift_crew set left_at = now() - interval '68 hours' where shift_id = pg_temp.s(13);
grant execute on all functions in schema pg_temp to authenticated;
set local role authenticated;

select pg_temp.as_user('d2');
select is(public.end_shift(pg_temp.s(1), now() - interval '3 hours') ->> 'status', 'already_ended', 'an assistant does not move the end');
select pg_temp.as_user('d1');
select is(public.end_shift(pg_temp.s(1)) ->> 'status', 'already_ended', 'without the driver''s time the automatic end stays');
select is(public.end_shift(pg_temp.s(1), now() - interval '3 hours') ->> 'status', 'ended', 'the driver''s later end …');
select is(pg_temp.end_of(1), 'by_hand 180', '… counts');
reset role;
select is((select left_at from public.shift_crew where shift_id = pg_temp.s(1) and role = 'driver'), now() - interval '3 hours', 'also for the driver on the crew');
select is((select left_at from public.shift_crew where shift_id = pg_temp.s(1) and role = 'assistant'), now() - interval '6 hours', 'who left earlier stays so');
set local role authenticated;
select is(public.end_shift(pg_temp.s(1), now() - interval '2 hours') ->> 'status', 'already_ended', 'sent again: a driver''s end stays');
select is(pg_temp.end_of(1), 'by_hand 180', '… as it was');

select is(public.end_shift(pg_temp.s(2), now() - interval '20 hours') ->> 'status', 'already_ended', 'more than 16 hours after the start: a forgotten shift');
select is(pg_temp.end_of(2), 'automatic 1800', '… keeps the automatic end');
select is(public.end_shift(pg_temp.s(2), now() - interval '35 hours') ->> 'status', 'ended', 'an earlier end still counts');

select pg_temp.as_user('d2');
select is(public.end_shift(pg_temp.s(3), now() - interval '11 hours') ->> 'status', 'ended', 'the phone''s next shift began meanwhile');
select is(pg_temp.end_of(3), 'by_hand 720', '… the end goes up to its start');
select is(public.end_shift(pg_temp.s(5), now() - interval '1 hour') ->> 'status', 'ended', 'the driver''s next shift on another phone');
select is(pg_temp.end_of(5), 'by_hand 420', '… counts the same');

select pg_temp.as_user('a1');
select is((select count(*)::integer from public.shift_overlap_note where shift_id = pg_temp.s(3) or other_shift_id = pg_temp.s(3)), 0, 'the same driver''s next shift: no note');
select is((select count(*)::integer from public.shift_overlap_note where shift_id = pg_temp.s(7) or other_shift_id = pg_temp.s(7)), 0, 'no note while the automatic end stands');
select public.end_shift(pg_temp.s(7), now() - interval '45 hours');
select is((select array[shift_id, other_shift_id] from public.shift_overlap_note where pg_temp.s(7) in (shift_id, other_shift_id)), array[pg_temp.s(7), pg_temp.s(8)],
  'another driver had the bus by then: a note for the office');
select is(public.end_shift(pg_temp.s(6), now() + interval '1 hour') ->> 'status', 'ended', 'the office may correct it too');
select is(pg_temp.end_of(6), 'by_hand 0', 'never in the future');

select pg_temp.as_user('d1');
select is(public.end_shift(pg_temp.s(9), now() - interval '83 hours') ->> 'status', 'already_ended', 'a forgotten shift is not stretched to the next one either');
select pg_temp.as_user('d2');
select is(public.end_shift(pg_temp.s(11), now() - interval '72 hours') ->> 'status', 'already_ended', 'the next shift had begun before the automatic end: nothing later');
select pg_temp.as_user('d1');
select is(public.end_shift(pg_temp.s(13), now() - interval '65 hours') ->> 'status', 'ended', 'a later end …');
reset role;
select is((select left_at from public.shift_crew where shift_id = pg_temp.s(13) and role = 'driver'), now() - interval '65 hours', '… for the driver');
select is((select left_at from public.shift_crew where shift_id = pg_temp.s(13) and role = 'assistant'), now() - interval '67 hours', '… the assistant left when their own next shift began');

select * from finish();
rollback;
