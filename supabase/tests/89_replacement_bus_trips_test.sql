-- A replacement bus takes over the trips of a planned shift
-- (20270304100000_replacement_bus_trips.sql, server#430). Demo operator of
-- seed.sql: trips 801 and 802, both usually with Bus 1 (701).
begin;
create extension if not exists pgtap with schema extensions;
select plan(24);

create function pg_temp.d(n integer) returns uuid language sql immutable as
  $$ select ('d0000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.v(n integer) returns uuid language sql immutable as
  $$ select ('a8900000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;

insert into public.vehicle (id, operator_id, name) values
  (pg_temp.v(2), pg_temp.d(1), 'Bus 2'), (pg_temp.v(3), pg_temp.d(1), 'Bus 3');
insert into auth.users (id, email) values (pg_temp.v(91), 'editor-89@example.test');
insert into public.staff_role (operator_id, user_id, role) values (pg_temp.d(1), pg_temp.v(91), 'editor');

select private.create_trip_instances('2026-11-30', '2026-11-30');
create function pg_temp.ti(n integer) returns uuid language sql stable as
  $$ select id from public.trip_instance where trip_id = pg_temp.d(n) and service_date = '2026-11-30' $$;
create function pg_temp.bus(p uuid) returns uuid language sql stable security definer as
  $$ select vehicle_id from public.trip_instance where id = p $$;
insert into public.trip_instance (id, operator_id, service_date, kind, title, vehicle_id) values
  (pg_temp.v(81), pg_temp.d(1), '2026-11-30', 'live', '{"ja": "遠足"}', pg_temp.d(701)),
  (pg_temp.v(82), pg_temp.d(1), '2026-11-30', 'live', '{"ja": "別のバス"}', pg_temp.v(3)),
  (pg_temp.v(83), pg_temp.d(1), '2026-11-30', 'live', '{"ja": "未定"}', null);

insert into public.planned_shift (id, operator_id, service_date, vehicle_id, starts_at, ends_at) values
  (pg_temp.v(1), pg_temp.d(1), '2026-11-30', pg_temp.d(701), '2026-11-30 07:00+09', '2026-11-30 12:00+09');

-- As an editor in Office, so rights are checked too.
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.v(91), 'role', 'authenticated')::text, true);

select throws_ok(
  format('insert into public.planned_shift_trip (operator_id, planned_shift_id, trip_instance_id, plan_vehicle_id) values (%L, %L, %L, %L)',
         pg_temp.d(1), pg_temp.v(1), pg_temp.v(81), pg_temp.v(2)),
  '42501', null, 'the apps cannot say that the plan sets the bus');
insert into public.planned_shift_trip (operator_id, planned_shift_id, trip_instance_id)
select pg_temp.d(1), pg_temp.v(1), x from unnest(array[pg_temp.v(81), pg_temp.v(82), pg_temp.v(83)]) x;
reset role;
insert into public.planned_shift_trip (operator_id, planned_shift_id, trip_instance_id)
select pg_temp.d(1), pg_temp.v(1), x from unnest(array[pg_temp.ti(801), pg_temp.ti(802)]) x;
update public.trip_instance set status = 'active', started_at = now() where id = pg_temp.ti(802);

set local role authenticated;
update public.planned_shift set vehicle_id = pg_temp.v(2) where id = pg_temp.v(1);
reset role;
select is(pg_temp.bus(pg_temp.ti(801)), pg_temp.v(2), 'a timetable trip moves to the replacement bus');
select is(pg_temp.bus(pg_temp.v(81)), pg_temp.v(2), 'so does a live trip');
select is(pg_temp.bus(pg_temp.v(82)), pg_temp.v(3), 'a trip on another bus stays there');
select is(pg_temp.bus(pg_temp.v(83)), null, 'a trip on no bus still runs on any');
select is(pg_temp.bus(pg_temp.ti(802)), null, 'a running trip stays as it is');
select is((select vehicle_id from public.trip where id = pg_temp.d(801)), pg_temp.d(701), 'the timetable stays as it is');
select is((select array_agg(trip_instance_id) from public.planned_shift_trip where plan_vehicle_id = pg_temp.v(2)), array[pg_temp.ti(801)],
  'the plan remembers whose bus it set');

update public.planned_shift set vehicle_id = pg_temp.v(3) where id = pg_temp.v(1);
select is(pg_temp.bus(pg_temp.ti(801)), pg_temp.v(3), 'a second replacement moves it again');

update public.planned_shift set vehicle_id = pg_temp.d(701) where id = pg_temp.v(1);
select is(pg_temp.bus(pg_temp.ti(801)), null, 'back on the usual bus: nothing special any more');
select is((select count(*)::int from public.planned_shift_trip where plan_vehicle_id is not null), 0, '… and nothing to take back');

update public.planned_shift set vehicle_id = pg_temp.v(2) where id = pg_temp.v(1);
update public.trip_instance set vehicle_id = pg_temp.v(3) where id = pg_temp.v(82);
update public.planned_shift set vehicle_id = null where id = pg_temp.v(1);
select is(pg_temp.bus(pg_temp.ti(801)), null, 'no bus planned any more: the usual one');
select isnt(pg_temp.bus(pg_temp.v(81)), null, 'a live trip keeps its bus');

update public.planned_shift set vehicle_id = pg_temp.v(2) where id = pg_temp.v(1);
select is(pg_temp.bus(pg_temp.ti(801)), pg_temp.v(2), 'a bus for a shift that had none: its timetable trips come along');
select is(pg_temp.bus(pg_temp.v(81)), pg_temp.v(2), '… and the live trip that was on the bus before');
select is(pg_temp.bus(pg_temp.v(82)), pg_temp.v(3), '… not the one on another bus');
select is(pg_temp.bus(pg_temp.v(83)), null, '… a trip on no bus still runs on any');
create temporary table x as select pg_temp.ti(801) as id;
grant select on x to authenticated;
set local role authenticated;
delete from public.planned_shift_trip where trip_instance_id = (select id from x);
reset role;
select is(pg_temp.bus(pg_temp.ti(801)), null, 'taken out of the plan: the usual bus');

update public.planned_shift set vehicle_id = pg_temp.d(701) where id = pg_temp.v(1);
insert into public.planned_shift_trip (operator_id, planned_shift_id, trip_instance_id) values (pg_temp.d(1), pg_temp.v(1), pg_temp.ti(801));
update public.planned_shift set vehicle_id = pg_temp.v(2) where id = pg_temp.v(1);
delete from public.planned_shift where id = pg_temp.v(1);
select is(pg_temp.bus(pg_temp.ti(801)), null, 'the plan deleted: the usual bus');

insert into public.planned_shift (id, operator_id, service_date, vehicle_id, starts_at, ends_at) values
  (pg_temp.v(1), pg_temp.d(1), '2026-11-30', pg_temp.d(701), '2026-11-30 07:00+09', '2026-11-30 12:00+09');
insert into public.planned_shift_trip (operator_id, planned_shift_id, trip_instance_id) values (pg_temp.d(1), pg_temp.v(1), pg_temp.ti(801));
update public.planned_shift set vehicle_id = pg_temp.v(2) where id = pg_temp.v(1);
-- A person gave the trip itself yet another bus: that stays.
update public.trip_instance set vehicle_id = pg_temp.v(3) where id = pg_temp.ti(801);
update public.planned_shift set vehicle_id = null where id = pg_temp.v(1);
select is(pg_temp.bus(pg_temp.ti(801)), pg_temp.v(3), 'a bus chosen for the trip stays when the shift loses its bus');
update public.trip_instance set vehicle_id = null where id = pg_temp.ti(801);
update public.planned_shift set vehicle_id = pg_temp.v(2) where id = pg_temp.v(1);
update public.trip_instance set vehicle_id = pg_temp.v(3) where id = pg_temp.ti(801);
delete from public.planned_shift_trip where trip_instance_id = pg_temp.ti(801);
select is(pg_temp.bus(pg_temp.ti(801)), pg_temp.v(3), '… and when the trip leaves the plan');
select ok(not has_any_column_privilege('authenticated', 'public.planned_shift_trip', 'update'), 'the apps move a trip by deleting and adding it');
select lives_ok(format('delete from public.vehicle where id = %L', pg_temp.v(2)), 'the replacement bus can be deleted');
select lives_ok(format('delete from public.operator where id = %L', pg_temp.d(1)), 'and the whole operator');

select * from finish();
rollback;
