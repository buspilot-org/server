-- Imported timetables leave Postgres (server#175).
--
-- The gtfs service no longer writes routes, stops, shapes, patterns, trips
-- or calendars of imported operators: the timetable files (server#172) hold
-- them, and riders, alerts, codes and follows name them by ref (server#174).
-- This deletes the rows it wrote before. Operator rows and `gtfs_source`
-- stay. Office operators are not touched.
--
-- What goes with the rows:
--   - follows by row of imported operators (there are no live users yet;
--     follows by ref stay);
--   - trip instances of imported trips (imports never run live);
--   - via cascades: alert deliveries by trip, slug histories, print sheets,
--     public route members, audience routes, posts on these routes.
-- Short codes keep their ref: deleting a row marks its code gone, and the
-- next timetable build revives it by ref (private.sync_public_codes_of_feed).
-- A code has a ref only if its operator's feed had a key when the code was
-- made, so this refuses to run while an imported operator with rows has a
-- code without one (its printed code could never come back).
--
-- The function stays: if the gtfs service still runs code from before
-- server#175 after this migration, it writes rows again, and calling it once
-- more removes them.

create function private.delete_imported_timetable_rows()
returns table (routes int, stops int, trips int)
language plpgsql
set search_path = ''
as $$
declare
  v_routes int;
  v_stops int;
  v_trips int;
begin
  if exists (select 1 from public.public_code c join public.operator o on o.id = c.operator_id
              where o.source = 'import' and c.ref is null and c.revoked_at is null
                and (c.route_id is not null or c.stop_id is not null)) then
    raise exception 'an imported operator has short codes without a ref: give its feed a key first'
      using errcode = 'check_violation';
  end if;
  create temp table imported_operator on commit drop as
    select o.id from public.operator o where o.source = 'import';

  delete from public.subscription s using imported_operator o
   where s.operator_id = o.id and (s.stop_id is not null or s.trip_id is not null);
  delete from public.trip_instance ti using imported_operator o where ti.operator_id = o.id;

  -- Per-row checks that have nothing to do here (no follows by row and no
  -- running trips left), but would run once per pattern stop.
  alter table public.pattern_stop disable trigger reconcile_follows;
  alter table public.pattern_stop disable trigger sync_pattern_stop_events;

  delete from public.trip t using imported_operator o where t.operator_id = o.id;
  get diagnostics v_trips = row_count;
  delete from public.trip_pattern p using imported_operator o where p.operator_id = o.id;

  alter table public.pattern_stop enable trigger reconcile_follows;
  alter table public.pattern_stop enable trigger sync_pattern_stop_events;

  delete from public.service_calendar c using imported_operator o where c.operator_id = o.id;
  delete from public.shape sh using imported_operator o where sh.operator_id = o.id;
  delete from public.route r using imported_operator o where r.operator_id = o.id;
  get diagnostics v_routes = row_count;
  delete from public.stop st using imported_operator o where st.operator_id = o.id;
  get diagnostics v_stops = row_count;

  drop table imported_operator;
  return query select v_routes, v_stops, v_trips;
end;
$$;

revoke all on function private.delete_imported_timetable_rows() from public, anon, authenticated;

select * from private.delete_imported_timetable_rows();
