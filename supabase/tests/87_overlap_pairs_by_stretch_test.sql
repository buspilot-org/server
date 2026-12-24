-- Pairs for the office's note when the other driver changed buses before the
-- late start or end arrived (20270301100000_overlap_pairs_by_stretch.sql,
-- server#418).
--
-- D2's shifts are set up as they were on the server; D1's start or end then
-- arrives late, through start_shift or end_shift. Each case has a day of its own.
begin;
create extension if not exists pgtap with schema extensions;
select plan(30);

insert into auth.users (id, email, is_anonymous) values
  ('b8700000-0000-4000-8000-0000000000e1', 'e-ops@example.test', false),
  ('b8700000-0000-4000-8000-0000000000d1', 'd1-ops@example.test', false),
  ('b8700000-0000-4000-8000-0000000000d2', 'd2-ops@example.test', false);
insert into public.operator (id, slug, name) values ('a8700000-0000-4000-8000-000000000001', 'overlap-pairs-test', '{"en": "A"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('a8700000-0000-4000-8000-000000000001', 'b8700000-0000-4000-8000-0000000000e1', 'editor'),
  ('a8700000-0000-4000-8000-000000000001', 'b8700000-0000-4000-8000-0000000000d1', 'driver'),
  ('a8700000-0000-4000-8000-000000000001', 'b8700000-0000-4000-8000-0000000000d2', 'driver');
insert into public.vehicle (id, operator_id, name, sign_in_required) values
  ('a8710000-0000-4000-8000-000000000001', 'a8700000-0000-4000-8000-000000000001', 'V1', true),
  ('a8710000-0000-4000-8000-000000000002', 'a8700000-0000-4000-8000-000000000001', 'V2', true),
  ('a8710000-0000-4000-8000-000000000003', 'a8700000-0000-4000-8000-000000000001', 'V3', true);
insert into public.driver_vehicle (operator_id, user_id, vehicle_id)
select 'a8700000-0000-4000-8000-000000000001', 'b8700000-0000-4000-8000-0000000000d1', v.id
  from public.vehicle v where v.operator_id = 'a8700000-0000-4000-8000-000000000001';

create function pg_temp.as_user(p text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', 'b8700000-0000-4000-8000-0000000000' || p, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.v(n integer) returns uuid language sql as $$ select ('a8710000-0000-4000-8000-00000000000' || n)::uuid $$;
create function pg_temp.s(n integer) returns uuid language sql as $$ select ('a8720000-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid $$;
-- Minute m of case day d (days before today).
create function pg_temp.t(d integer, m integer) returns timestamptz language sql as $$ select now() - make_interval(days => d) + make_interval(mins => m) $$;

-- Shift n of driver p_who on day d: the buses as [[vehicle, minute], …], and its end.
create function pg_temp.was(n integer, p_who text, d integer, p_buses integer[], p_end integer, p_how public.shift_ended_how default 'by_hand')
returns void language plpgsql security definer as $$
declare
  k integer := array_length(p_buses, 1);
begin
  insert into public.shift (id, operator_id, vehicle_id, vehicle_name, tracking_device_id, started_by, started_at, ended_at, ended_how)
  values (pg_temp.s(n), 'a8700000-0000-4000-8000-000000000001', pg_temp.v(p_buses[k][1]), 'V' || p_buses[k][1], 'PHONE-OPS-' || n || '-00000',
          ('b8700000-0000-4000-8000-0000000000' || p_who)::uuid, pg_temp.t(d, p_buses[1][2]), pg_temp.t(d, p_end),
          case when p_end is not null then p_how end);
  insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking, joined_at, left_at)
  values ('a8700000-0000-4000-8000-000000000001', pg_temp.s(n), ('b8700000-0000-4000-8000-0000000000' || p_who)::uuid, 'driver', true,
          pg_temp.t(d, p_buses[1][2]), pg_temp.t(d, p_end));
  for i in 2 .. k loop
    insert into public.shift_vehicle_change (operator_id, shift_id, from_vehicle_id, from_vehicle_name, to_vehicle_id, to_vehicle_name, changed_at)
    values ('a8700000-0000-4000-8000-000000000001', pg_temp.s(n), pg_temp.v(p_buses[i - 1][1]), 'V' || p_buses[i - 1][1],
            pg_temp.v(p_buses[i][1]), 'V' || p_buses[i][1], pg_temp.t(d, p_buses[i][2]));
  end loop;
end;
$$;
-- D1's start of shift n on bus v at minute m, and D1's own end, both arriving now.
create function pg_temp.late(n integer, v integer, d integer, m integer) returns text language sql as $$
  select public.start_shift(pg_temp.v(v), 'PHONE-OPS-' || n || '-00000', null, false, pg_temp.s(n), pg_temp.t(d, m)) ->> 'status'
$$;
create function pg_temp.ends(n integer, d integer, m integer) returns text language sql as $$
  select public.end_shift(pg_temp.s(n), pg_temp.t(d, m)) ->> 'status'
$$;
-- The pairs kept for shift n and the D2 (or other) shift of its case, and the note as "bus from-to" in minutes of day d.
create function pg_temp.pairs(n integer) returns integer language sql security definer as $$
  select count(*)::integer from public.shift_overlap
   where pg_temp.s(n) in (shift_id, other_shift_id) and pg_temp.s(n + 1) in (shift_id, other_shift_id)
$$;
create function pg_temp.note(n integer, d integer) returns text language plpgsql as $$
declare
  v text;
begin
  perform pg_temp.as_user('e1');
  select string_agg(x.vehicle_name || ' ' || (extract(epoch from x.overlap_from - pg_temp.t(d, 0)) / 60)::integer || '-'
                    || coalesce(((extract(epoch from x.overlap_to - pg_temp.t(d, 0)) / 60)::integer)::text, 'now'), ', ')
    into v
    from public.shift_overlap_note x where pg_temp.s(n) in (x.shift_id, x.other_shift_id);
  perform pg_temp.as_user('d1');
  return v;
end;
$$;
grant execute on all functions in schema pg_temp to authenticated;

-- Shift n and n + 1 are a case. Late starts, days 1 to 4: D2 (day 4: D1) on V1, then on V2; still open on day 1.
select pg_temp.was(2, 'd2', 1, '{{1,0},{2,40}}', null),
       pg_temp.was(4, 'd2', 2, '{{1,0},{2,40}}', 90),
       pg_temp.was(6, 'd2', 3, '{{1,0},{2,40}}', 90),
       pg_temp.was(8, 'd1', 4, '{{1,0},{2,40}}', 90);
-- Late ends, days 10 to 14: D1's shift ended by itself at minute 60 (day 14: moved on to 130 by late positions).
select pg_temp.was(11, 'd1', 10, '{{1,0}}', 60, 'automatic'), pg_temp.was(12, 'd2', 10, '{{1,70},{2,100}}', 200),
       pg_temp.was(13, 'd1', 11, '{{1,0}}', 60, 'automatic'), pg_temp.was(14, 'd2', 11, '{{2,70},{1,130}}', 200),
       pg_temp.was(15, 'd1', 12, '{{1,0}}', 60, 'automatic'), pg_temp.was(16, 'd1', 12, '{{2,130},{3,150}}', 200),
       pg_temp.was(17, 'd1', 13, '{{1,0},{2,30}}', 60, 'automatic'), pg_temp.was(18, 'd2', 13, '{{1,40},{3,90}}', 200),
       pg_temp.was(19, 'd1', 14, '{{1,0}}', 130, 'automatic'), pg_temp.was(20, 'd2', 14, '{{1,70},{2,100}}', 200);

set local role authenticated;
select pg_temp.as_user('d1');

-- -----------------------------------------------------------------------------
-- A late start
-- -----------------------------------------------------------------------------

select is(pg_temp.late(3, 1, 2, 10), 'started', 'D1''s start on V1 arrives; D2 had changed to V2, and ended');
select is(pg_temp.ends(3, 2, 120), 'ended', '… and D1''s end');
select is(pg_temp.note(3, 2), 'V1 10-40', 'the office hears of the time both were on V1');

select is(pg_temp.late(5, 1, 3, 40), 'started', 'D1 starts on V1 at the moment D2 left it');
select is(pg_temp.pairs(5), 0, 'never together: no pair');
select is(pg_temp.ends(5, 3, 120), 'ended', '… nor after D1''s end');
select is(pg_temp.pairs(5), 0, '… is there one');

select is(pg_temp.late(7, 1, 4, 10), 'started', 'D1''s start; D1 was on V1 with another phone too');
select is(pg_temp.pairs(7), 0, 'one person is not two drivers');
select is(pg_temp.ends(7, 4, 120), 'ended', 'fixture: over');

select is(pg_temp.late(1, 1, 1, 10), 'started', 'D1''s start arrives while D2 is still in the shift, on V2');
select is(pg_temp.note(1, 1), 'V1 10-40', 'a note with the time until D2 left V1');
select is(pg_temp.late(1, 1, 1, 10), 'already_started', 'sent again …');
select is(pg_temp.pairs(1), 1, '… it stays one pair');

-- -----------------------------------------------------------------------------
-- A late end
-- -----------------------------------------------------------------------------

select is(pg_temp.pairs(11), 0, 'fixture: no pair while D1''s automatic end stands');
select is(pg_temp.ends(11, 10, 120), 'ended', 'D1''s own end arrives, later; D2 had come to V1 and changed to V2');
select is(pg_temp.note(11, 10), 'V1 70-100', 'the office hears of the time both were on V1');

select is(pg_temp.ends(19, 14, 120), 'ended', 'D1''s own end, earlier than the automatic one that late positions had moved on');
select is(pg_temp.note(19, 14), 'V1 70-100', '… the same note');

select is(pg_temp.ends(13, 11, 120), 'ended', 'D1''s later end; D2 came to V1 only after it');
select is(pg_temp.pairs(13), 0, 'never together: no pair, though D2''s shift is on V1');
select is(pg_temp.ends(15, 12, 160), 'ended', 'D1''s later end, up to D1''s next shift');
select is(pg_temp.pairs(15), 0, 'one person is not two drivers');
select is(pg_temp.ends(17, 13, 120), 'ended', 'D1 had changed to V2 before D2 came to V1');
select is(pg_temp.pairs(17), 0, 'never together: no pair');

-- -----------------------------------------------------------------------------
-- One pair, whichever came late; put away stays put away
-- -----------------------------------------------------------------------------

reset role;
update public.shift set ended_at = pg_temp.t(2, 60), ended_how = 'automatic' where id = pg_temp.s(3);
set local role authenticated;
select is(pg_temp.ends(3, 2, 120), 'ended', 'a late start, an automatic end, then the driver''s own: the end is taken');
select is(pg_temp.pairs(3), 1, '… and it stays one pair');
select is(pg_temp.note(3, 2), 'V1 10-40', '… with its note');
reset role;
insert into public.shift_overlap (operator_id, shift_id, other_shift_id, resolved_at)
values ('a8700000-0000-4000-8000-000000000001', pg_temp.s(18), pg_temp.s(17), now());
update public.shift_vehicle_change set changed_at = pg_temp.t(13, 50) where shift_id = pg_temp.s(17);
select private.record_shift_overlaps(pg_temp.s(17));
select is((select array_agg(shift_id) from public.shift_overlap where pg_temp.s(17) in (shift_id, other_shift_id)), array[pg_temp.s(18)],
  'together now, but the pair is known the other way round and put away: no second one');
set local role authenticated;
select throws_ok($$ select private.record_shift_overlaps(pg_temp.s(17)) $$, '42501', null, 'nobody calls the helper directly');

select * from finish();
rollback;
