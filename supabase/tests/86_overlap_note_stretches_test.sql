-- shift_overlap_note after "Change bus" (20270228100000_overlap_note_stretches.sql,
-- server#416): the bus both drivers were on, and only that time.
--
-- Shift 1 (D1) starts on V1 60 minutes ago without signal, shift 2 (D2) on V1
-- 50 minutes ago; each case sets the ends and the changes anew.
begin;
create extension if not exists pgtap with schema extensions;
select plan(33);

insert into auth.users (id, email, is_anonymous) values
  ('b8600000-0000-4000-8000-0000000000e1', 'e-ons@example.test', false),
  ('b8600000-0000-4000-8000-0000000000d1', 'd1-ons@example.test', false),
  ('b8600000-0000-4000-8000-0000000000d2', 'd2-ons@example.test', false),
  ('b8600000-0000-4000-8000-0000000000f1', 'u-ons@example.test', false);
insert into public.operator (id, slug, name) values
  ('a8600000-0000-4000-8000-000000000001', 'overlap-stretch-test', '{"en": "A"}'),
  ('a8600000-0000-4000-8000-000000000002', 'overlap-stretch-other', '{"en": "O"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('a8600000-0000-4000-8000-000000000001', 'b8600000-0000-4000-8000-0000000000e1', 'editor'),
  ('a8600000-0000-4000-8000-000000000001', 'b8600000-0000-4000-8000-0000000000d1', 'driver'),
  ('a8600000-0000-4000-8000-000000000001', 'b8600000-0000-4000-8000-0000000000d2', 'driver'),
  ('a8600000-0000-4000-8000-000000000002', 'b8600000-0000-4000-8000-0000000000f1', 'owner');
insert into public.vehicle (id, operator_id, name, sign_in_required) values
  ('a8610000-0000-4000-8000-000000000001', 'a8600000-0000-4000-8000-000000000001', 'V1', true),
  ('a8610000-0000-4000-8000-000000000002', 'a8600000-0000-4000-8000-000000000001', 'V2', true),
  ('a8610000-0000-4000-8000-000000000003', 'a8600000-0000-4000-8000-000000000001', 'V3', true);
insert into public.driver_vehicle (operator_id, user_id, vehicle_id)
select 'a8600000-0000-4000-8000-000000000001', u.id, v.id
  from public.vehicle v, (values ('b8600000-0000-4000-8000-0000000000d1'::uuid), ('b8600000-0000-4000-8000-0000000000d2')) u(id)
 where v.operator_id = 'a8600000-0000-4000-8000-000000000001';

create function pg_temp.as_user(p text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', 'b8600000-0000-4000-8000-0000000000' || p, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.v(n integer) returns uuid language sql as $$ select ('a8610000-0000-4000-8000-00000000000' || n)::uuid $$;
create function pg_temp.s(n integer) returns uuid language sql as $$ select ('a8620000-0000-4000-8000-00000000000' || n)::uuid $$;
create function pg_temp.ago(p_min integer) returns timestamptz language sql as $$ select now() - make_interval(mins => p_min) $$;

-- Sets shift n: the buses it was on as [[vehicle, minutes ago], …], and its end (null: open).
create function pg_temp.shift_was(n integer, p_buses integer[], p_end integer default null, p_how public.shift_ended_how default 'by_hand')
returns void language plpgsql security definer as $$
declare
  k integer := array_length(p_buses, 1);
begin
  delete from public.shift_vehicle_change where shift_id = pg_temp.s(n);
  update public.shift
     set vehicle_id = pg_temp.v(p_buses[k][1]), vehicle_name = 'V' || p_buses[k][1], started_at = pg_temp.ago(p_buses[1][2]),
         ended_at = pg_temp.ago(p_end), ended_how = case when p_end is not null then p_how end
   where id = pg_temp.s(n);
  for i in 2 .. k loop
    insert into public.shift_vehicle_change (operator_id, shift_id, from_vehicle_id, from_vehicle_name, to_vehicle_id, to_vehicle_name, changed_at)
    values ('a8600000-0000-4000-8000-000000000001', pg_temp.s(n), pg_temp.v(p_buses[i - 1][1]), 'V' || p_buses[i - 1][1],
            pg_temp.v(p_buses[i][1]), 'V' || p_buses[i][1], pg_temp.ago(p_buses[i][2]));
  end loop;
end;
$$;
-- The note as "bus from-to" in minutes ago; null without a note.
create function pg_temp.note() returns text language sql as $$
  select n.vehicle_name || ' ' || (extract(epoch from now() - n.overlap_from) / 60)::integer || '-'
         || coalesce(((extract(epoch from now() - n.overlap_to) / 60)::integer)::text, 'now')
    from public.shift_overlap_note n
$$;
grant execute on all functions in schema pg_temp to authenticated, anon, service_role;

-- -----------------------------------------------------------------------------
-- With the real functions: both start on V1 without signal, then D1 changes
-- -----------------------------------------------------------------------------

set local role authenticated;
select pg_temp.as_user('d1');
select is(public.start_shift(pg_temp.v(1), 'PHONE-ONS-D1-00000', null, false, pg_temp.s(1), pg_temp.ago(60)) ->> 'status', 'started', 'D1 starts on V1');
select pg_temp.as_user('d2');
select is(public.start_shift(pg_temp.v(1), 'PHONE-ONS-D2-00000', null, false, pg_temp.s(2), pg_temp.ago(50)) ->> 'status', 'started', 'D2 too, without signal');
select pg_temp.as_user('e1');
select is(pg_temp.note(), 'V1 50-now', 'no change of bus: as before');
select pg_temp.as_user('d1');
select is(public.change_shift_vehicle(pg_temp.s(1), pg_temp.v(2)) ->> 'status', 'changed', 'D1 changes to V2');
reset role;
update public.shift_vehicle_change set changed_at = pg_temp.ago(20) where shift_id = pg_temp.s(1);
set local role authenticated;
select is((select count(*) from public.shift_overlap_note), 0::bigint, 'drivers do not see the note');
select pg_temp.as_user('f1');
select is((select count(*) from public.shift_overlap_note), 0::bigint, 'nor does another operator');
select pg_temp.as_user('e1');
select is(pg_temp.note(), 'V1 50-20', 'the other shift changed away: the bus both were on, until then');
select is((select vehicle_id from public.shift_overlap_note), pg_temp.v(1), '… with its ID');
select is(
  (select array[started_at, other_started_at] from public.shift_overlap_note), array[pg_temp.ago(50), pg_temp.ago(60)],
  'the shifts'' own times stay whole');

-- -----------------------------------------------------------------------------
-- Changed away, came back, never together, only a moment
-- -----------------------------------------------------------------------------

select pg_temp.shift_was(1, '{{1,60}}'), pg_temp.shift_was(2, '{{1,50},{2,30}}');
select is(pg_temp.note(), 'V1 50-30', 'the shift started without signal changed away: V1, not the bus it is on now');
select pg_temp.shift_was(2, '{{1,50},{2,30}}', 10);
select is(pg_temp.note(), 'V1 50-30', '… also after it ended');

select pg_temp.shift_was(2, '{{1,50},{2,30},{1,10}}');
select is(pg_temp.note(), 'V1 10-now', 'came back: the time still going on, though it is shorter');
select pg_temp.shift_was(2, '{{1,50},{2,30},{1,4}}');
select is(pg_temp.note(), 'V1 50-30', 'back for only a moment: still the time before');
select pg_temp.shift_was(2, '{{1,50},{2,30},{1,20}}', 10);
select is(pg_temp.note(), 'V1 50-30', 'nothing going on any more: the longest');
select pg_temp.shift_was(2, '{{1,50},{2,40},{1,30}}', 10);
select is(pg_temp.note(), 'V1 30-10', '… whichever came first');

select pg_temp.shift_was(1, '{{1,60},{3,30}}'), pg_temp.shift_was(2, '{{2,50},{3,20}}');
select is(pg_temp.note(), 'V3 20-now', 'both changed to one bus');

select pg_temp.shift_was(1, '{{1,60},{2,40}}'), pg_temp.shift_was(2, '{{1,40}}');
select is((select count(*) from public.shift_overlap_note), 0::bigint, 'never together: one left when the other came');
select pg_temp.shift_was(1, '{{1,60},{2,30}}'), pg_temp.shift_was(2, '{{2,50},{1,30}}');
select is((select count(*) from public.shift_overlap_note), 0::bigint, 'never together: they swapped buses');
select pg_temp.shift_was(1, '{{1,60},{2,47}}'), pg_temp.shift_was(2, '{{1,50}}');
select is((select count(*) from public.shift_overlap_note), 0::bigint, 'only a moment together');
select pg_temp.shift_was(1, '{{1,60},{2,46},{1,30},{2,26}}');
select is((select count(*) from public.shift_overlap_note), 0::bigint, 'two moments do not add up');
select pg_temp.shift_was(1, '{{1,60},{2,45}}');
select is((select count(*) from public.shift_overlap_note), 0::bigint, 'exactly five minutes is not more than five');

-- -----------------------------------------------------------------------------
-- Ends
-- -----------------------------------------------------------------------------

select pg_temp.shift_was(1, '{{1,60}}', 20, 'automatic'), pg_temp.shift_was(2, '{{1,50}}');
select is((select count(*) from public.shift_overlap_note), 0::bigint, 'the first on the bus ended there by itself: no news');
select pg_temp.shift_was(1, '{{1,60},{2,30}}', 20, 'automatic');
select is(pg_temp.note(), 'V1 50-30', 'it changed the bus before it ended by itself: that time was real');
select pg_temp.shift_was(1, '{{2,60},{1,40}}', 20, 'automatic');
select is(pg_temp.note(), 'V1 40-20', 'it came to the bus second and then ended by itself: still a note');
select pg_temp.shift_was(1, '{{1,60},{2,10}}', 30);
select is(pg_temp.note(), 'V1 50-30', 'an end dated before the change counts');
select pg_temp.shift_was(1, '{{1,60},{2,10}}', 30, 'automatic');
select is((select count(*) from public.shift_overlap_note), 0::bigint, '… also one by itself');

-- -----------------------------------------------------------------------------
-- Deleted vehicle, putting away
-- -----------------------------------------------------------------------------

select pg_temp.shift_was(1, '{{1,60},{2,30}}'), pg_temp.shift_was(2, '{{1,50},{3,20}}');
reset role;
update public.shift_vehicle_change set from_vehicle_name = 'V1 old' where shift_id = pg_temp.s(1);
set local role service_role;
select is(pg_temp.note(), 'V1 50-30', 'a renamed bus is the same bus; the service role reads the note too');
reset role;
update public.shift_vehicle_change set from_vehicle_name = 'V1' where shift_id = pg_temp.s(1);
delete from public.vehicle where id = pg_temp.v(1);
set local role authenticated;
select is(pg_temp.note(), 'V1 50-30', 'a deleted vehicle: the note stays, with its name');
select is((select vehicle_id from public.shift_overlap_note), null, '… and no ID');

-- Two different deleted buses are not one bus.
reset role;
update public.shift_vehicle_change set from_vehicle_name = 'V9' where shift_id = pg_temp.s(1);
set local role authenticated;
select is((select count(*) from public.shift_overlap_note), 0::bigint, 'two deleted buses with different names: no note');
reset role;
update public.shift_vehicle_change set from_vehicle_name = 'V1' where shift_id = pg_temp.s(1);
set local role anon;
select throws_ok($$ select private.shift_stretches(pg_temp.s(1)) $$, '42501', null, 'the helper is not for anonymous callers');
set local role authenticated;

select is(public.resolve_shift_overlap((select id from public.shift_overlap_note)) ->> 'status', 'resolved', 'an editor puts it away');
select is((select count(*) from public.shift_overlap_note), 0::bigint, '… and it is gone');

select * from finish();
rollback;
