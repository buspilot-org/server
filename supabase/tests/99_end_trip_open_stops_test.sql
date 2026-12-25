-- Ending a trip whose last stops are served in any order
-- (20270321100000_end_trip_open_stops.sql, server#516): completed only once
-- none of them is left to serve, else it ends early, so the engine tells the
-- riders who follow a stop the bus won't come to.
--
-- Fixture (operator X): editor E, driver D (open shift on B1), stops S1-S4
-- about 1 km apart, S5 some 55 m from S4 (the same place for the engine).
-- pg_temp.trip() makes a running live trip on B1 from stop, mark and state.
begin;
create extension if not exists pgtap with schema extensions;
select plan(26);

insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values
  ('b9900000-0000-4000-8000-0000000000e1', 'editor-open-stops@example.test', false, '{}'),
  ('b9900000-0000-4000-8000-0000000000d1', 'driver-open-stops@example.test', false, '{}');
insert into public.operator (id, slug, name, timezone) values
  ('a9900000-0000-4000-8000-000000000001', 'open-stops-test', '{"en": "X"}', 'Asia/Tokyo');
insert into public.staff_role (operator_id, user_id, role) values
  ('a9900000-0000-4000-8000-000000000001', 'b9900000-0000-4000-8000-0000000000e1', 'editor'),
  ('a9900000-0000-4000-8000-000000000001', 'b9900000-0000-4000-8000-0000000000d1', 'driver');
insert into public.vehicle (id, operator_id, name) values
  ('a9910000-0000-4000-8000-000000000001', 'a9900000-0000-4000-8000-000000000001', 'B1');
insert into public.stop (id, operator_id, name, location)
select ('a9930000-0000-4000-8000-00000000000' || n)::uuid, 'a9900000-0000-4000-8000-000000000001',
       jsonb_build_object('en', 'S' || n),
       extensions.st_setsrid(extensions.st_makepoint(135.7, case when n = 5 then 35.0405 else 35.0 + n * 0.01 end), 4326)::extensions.geography
  from generate_series(1, 5) as n;
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_by) values
  ('a9980000-0000-4000-8000-000000000001', 'a9900000-0000-4000-8000-000000000001', 'a9910000-0000-4000-8000-000000000001', 'B1', 'b9900000-0000-4000-8000-0000000000d1');
insert into public.shift_crew (operator_id, shift_id, user_id, role, joined_at) values
  ('a9900000-0000-4000-8000-000000000001', 'a9980000-0000-4000-8000-000000000001', 'b9900000-0000-4000-8000-0000000000d1', 'driver', now());

-- A running trip along the stops p_stops (S1 = 1, ...): '*' marks one of the
-- stops in any order; the letter is its state (u, h = approaching, a, d, p; - = no row).
create function pg_temp.trip(p_n integer, p_stops text[]) returns uuid language plpgsql security definer as $$
declare
  v_id uuid := ('a9970000-0000-4000-8000-0000000000' || lpad(p_n::text, 2, '0'))::uuid;
  s text;
  i integer := 0;
begin
  insert into public.trip_instance (id, operator_id, service_date, kind, vehicle_id, status, started_by, title)
  values (v_id, 'a9900000-0000-4000-8000-000000000001', (now() at time zone 'Asia/Tokyo')::date, 'live',
          'a9910000-0000-4000-8000-000000000001', 'planned', 'driver', '{"en": "Back from the game"}');
  foreach s in array p_stops loop
    i := i + 1;
    insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id, any_order)
    values ('a9900000-0000-4000-8000-000000000001', v_id, i * 10, ('a9930000-0000-4000-8000-00000000000' || left(s, 1))::uuid, s like '%*%');
  end loop;
  update public.trip_instance set status = 'active', started_at = now() - interval '1 hour' where id = v_id;
  delete from public.stop_event where trip_instance_id = v_id;
  insert into public.stop_event (operator_id, trip_instance_id, stop_sequence, state, arrived_at, departed_at, passed_at)
  select 'a9900000-0000-4000-8000-000000000001', v_id, x.n * 10,
         (case right(x.s, 1) when 'u' then 'upcoming' when 'h' then 'approaching' when 'a' then 'arrived' when 'd' then 'departed' else 'passed' end)::public.stop_event_state,
         case when right(x.s, 1) in ('a', 'd') then now() end,
         case when right(x.s, 1) = 'd' then now() end,
         case when right(x.s, 1) = 'p' then now() end
    from unnest(p_stops) with ordinality as x(s, n)
   where right(x.s, 1) <> '-';
  return v_id;
end;
$$;
-- Ends such a trip as the caller: what the function answers.
create function pg_temp.ends(p_n integer, p_stops text[]) returns text language plpgsql as $$
begin
  return public.end_trip_early(pg_temp.trip(p_n, p_stops), 'other') ->> 'status';
end;
$$;
create function pg_temp.row_of(p_n integer) returns text language sql security definer as $$
  select status::text || '/' || coalesce(end_reason::text, '-') from public.trip_instance
   where id = ('a9970000-0000-4000-8000-0000000000' || lpad(p_n::text, 2, '0'))::uuid
$$;
grant execute on function pg_temp.trip(integer, text[]), pg_temp.ends(integer, text[]), pg_temp.row_of(integer) to authenticated;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b9900000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);

-- -----------------------------------------------------------------------------
-- A stop is left to serve: the trip ends early
-- -----------------------------------------------------------------------------

select is(pg_temp.ends(1, '{1d,2*u,3*d}'), 'ended', 'the last one in the plan served, another one open: ended');
select is(pg_temp.row_of(1), 'cancelled/other', 'stored as cancelled, with the reason');
select is(pg_temp.ends(2, '{1d,2*u,3*a}'), 'ended', 'also while the bus stands at the last one in the plan');
select is(pg_temp.ends(3, '{1d,2*h,3*d}'), 'ended', 'a stop the bus is coming near is not served yet');
select is(pg_temp.ends(4, '{1d,2*d,3*u}'), 'ended', 'the last one in the plan open: ended, as before');
select is(pg_temp.ends(5, '{1d,2*d,3*u,4*d}'), 'ended', 'one of three open: ended');
select is(pg_temp.ends(6, '{1d,2*-,3*d}'), 'ended', 'a stop without a row of its own is open');
select is(pg_temp.ends(7, '{1d,2*u,3*u}'), 'ended', 'none of them served: ended');
reset role;
select is(
  (select jsonb_agg(e ->> 'state' order by (e ->> 'sequence')::integer)::text || ' ' || status::text
     from public.trip_track, jsonb_array_elements(stops) e
    where trip_instance_id = 'a9970000-0000-4000-8000-000000000001' group by status),
  '["departed", "upcoming", "departed"] cancelled', 'the history says so: ended early, one stop not served');
set local role authenticated;

-- -----------------------------------------------------------------------------
-- None is left: completed
-- -----------------------------------------------------------------------------

select is(pg_temp.ends(11, '{1d,2*d,3*a}'), 'completed', 'all served, in the order of the plan');
select is(pg_temp.row_of(11), 'completed/-', 'completed, without a reason');
select is(pg_temp.ends(12, '{1d,2*a,3*d}'), 'completed', 'all served, the other way round');
select is(pg_temp.ends(13, '{1d,2*d,3*p,4*d}'), 'completed', 'the last open one was driven past');

-- Stops at the same place (75 m) are served together while the bus is there.
select is(pg_temp.ends(21, '{1d,4*a,5*u}'), 'completed', 'the bus stands at one of two at the same place: both are served');
select is(pg_temp.ends(22, '{1d,4*u,5*a}'), 'completed', 'whichever of the two');
select is(pg_temp.ends(23, '{1d,3*u,4*a,5*u}'), 'ended', 'a third one elsewhere is open: ended');
select is(pg_temp.ends(24, '{1d,4*u,5*d}'), 'ended', 'the bus has left and the other one is still open: ended');
select is(pg_temp.ends(25, '{4a,2*d,5*u}'), 'ended', 'the same place as a stop in order does not count');

-- -----------------------------------------------------------------------------
-- Stops in order: as before, the last stop decides
-- -----------------------------------------------------------------------------

select is(pg_temp.ends(31, '{1d,2p,3a}'), 'completed', 'in order, at the final stop, one driven past');
select is(pg_temp.ends(32, '{1d,2u,3a}'), 'completed', 'in order, a stop added behind the bus does not count');
select is(pg_temp.ends(33, '{1d,2a,3u}'), 'ended', 'in order, on the way');
select is(pg_temp.ends(34, '{1d,2u,3*a}'), 'completed', 'one marked stop alone means the same as none');
select is(pg_temp.ends(35, '{1*u,2*d,3*d}'), 'completed', 'the first stop is never one of them');

-- -----------------------------------------------------------------------------
-- Office
-- -----------------------------------------------------------------------------

select set_config('request.jwt.claims', '{"sub": "b9900000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select is(pg_temp.ends(41, '{1d,2*u,3*d}'), 'ended', 'an editor ends it: the same');
select is(
  public.end_trip_early(pg_temp.trip(42, '{1d,2*u,3*d}'), p_only_planned => true),
  '{"status": "already_started", "trip_status": "active"}'::jsonb, 'only planned: it keeps running');
select is(pg_temp.row_of(42), 'active/-', 'and is left as it is');

select * from finish();
rollback;
