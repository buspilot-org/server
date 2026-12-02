-- Guard against server#116 coming back: the rider app's catalogue query
--   service_calendar?select=…,calendar_exception(…)
-- must stay fast with as many calendars, trips and exceptions as the GTFS
-- import of Hyogo and Toyama brings (~190 calendars, ~2,000 exceptions,
-- ~5,000 trips).
--
-- Fixture: one public operator with 20 routes, 200 calendars of 50 trips
-- each (10,000 trips) and 10 exceptions per calendar (2,000 exceptions).
-- With the per-trip, per-exception checks before
-- 20261219100000_calendar_access_speed.sql this took several seconds on a
-- laptop (and ran into the 8 s statement timeout on the hosted project);
-- now it takes well under 100 ms. The limit of 1 s leaves room for slow
-- machines while still failing on a per-trip or per-exception check.
begin;
create extension if not exists pgtap with schema extensions;
select plan(3);

insert into public.operator (id, slug, name, timezone, languages, default_visibility) values
  ('da000000-0000-4000-8000-000000000001', 'test-timing', '{"en": "Timing", "ja": "計測"}', 'Asia/Tokyo', '{ja,en}', 'public');

insert into public.route (id, operator_id, name, short_name)
select ('da000000-0000-4000-8000-' || lpad(to_hex(1000 + r), 12, '0'))::uuid, 'da000000-0000-4000-8000-000000000001',
       json_build_object('en', 'Route ' || r, 'ja', '路線' || r)::jsonb, r::text
  from generate_series(1, 20) r;
insert into public.trip_pattern (id, operator_id, route_id, name)
select ('da000000-0000-4000-8000-' || lpad(to_hex(2000 + r), 12, '0'))::uuid, 'da000000-0000-4000-8000-000000000001',
       ('da000000-0000-4000-8000-' || lpad(to_hex(1000 + r), 12, '0'))::uuid, 'P' || r
  from generate_series(1, 20) r;
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date)
select ('da000000-0000-4000-8000-' || lpad(to_hex(10000 + c), 12, '0'))::uuid, 'da000000-0000-4000-8000-000000000001',
       'C' || c, 31, '2026-04-01', '2027-03-31'
  from generate_series(1, 200) c;
insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type)
select 'da000000-0000-4000-8000-000000000001', ('da000000-0000-4000-8000-' || lpad(to_hex(10000 + c), 12, '0'))::uuid,
       date '2026-05-01' + 7 * e, date '2026-05-01' + 7 * e, 'removed'
  from generate_series(1, 200) c, generate_series(1, 10) e;
insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time)
select 'da000000-0000-4000-8000-000000000001',
       ('da000000-0000-4000-8000-' || lpad(to_hex(2000 + 1 + (c + t) % 20), 12, '0'))::uuid,
       ('da000000-0000-4000-8000-' || lpad(to_hex(10000 + c), 12, '0'))::uuid,
       6 * 3600 + t * 600
  from generate_series(1, 200) c, generate_series(1, 50) t;
set constraints all immediate;
set constraints all deferred;
analyze public.trip, public.trip_pattern, public.service_calendar, public.calendar_exception;

insert into auth.users (id, is_anonymous) values ('fa000000-0000-4000-8000-00000000000a', true);
insert into public.device (id) values ('fa000000-0000-4000-8000-00000000000a');

-- The catalogue query in the shape PostgREST runs it, as a rider; returns
-- milliseconds, calendars and exceptions seen.
create function pg_temp.catalogue() returns table (ms numeric, calendars integer, exceptions integer)
language plpgsql as $$
declare t0 timestamptz := clock_timestamp();
begin
  select count(*)::integer, coalesce(sum(jsonb_array_length(s.x)), 0)::integer
    into calendars, exceptions
    from (select c.id,
                 (select coalesce(jsonb_agg(jsonb_build_object('start_date', e.start_date, 'end_date', e.end_date,
                                                               'type', e.type, 'reason', e.reason)), '[]')
                    from public.calendar_exception e
                   where e.calendar_id = c.id) as x
            from public.service_calendar c
           where c.operator_id = 'da000000-0000-4000-8000-000000000001') s;
  ms := extract(epoch from clock_timestamp() - t0) * 1000;
  return next;
end;
$$;
grant execute on all functions in schema pg_temp to authenticated;

select set_config('role', 'authenticated', true),
       set_config('request.jwt.claims', '{"sub": "fa000000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);
select pg_temp.catalogue();  -- warm up
create temp table result as select * from pg_temp.catalogue();

select is((select calendars from result), 200, 'the rider sees all 200 calendars of the public operator');
select is((select exceptions from result), 2000, 'and all 2,000 exceptions');
select cmp_ok((select ms from result), '<', 1000::numeric,
  'catalogue query of 200 calendars, 10,000 trips and 2,000 exceptions under 1 s (server#116)');
reset role;

select * from finish();
rollback;
