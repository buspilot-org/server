-- Ended timetables leave the rider app's search (server#525).
--
-- private.search_scope() had no date filter: a stop that a new timetable
-- dropped was found for good, and the listed area files only ever grew.
--
-- A trip is now in the scope until the day after its calendar's last day, by
-- the operator's time zone: yesterday's trips can still run after midnight.
-- It is the same rule as for trip_pattern.valid_until (20270323100000). A
-- timetable that starts later is in the scope already.
--
-- `shown_until` tells the engine when a trip leaves. No row changes then, so
-- no catalog version moves: the engine reads the operator again at that time.
--
-- private.gtfs_export_scope() stays as it is. The published GTFS-JP file and
-- its preview in Office use it, and that export chooses its days itself.

-- Owners may write any text into operator.timezone. An unknown one must not
-- make the engine's read of all listed operators fail.
create function private.timezone_or_default(p_timezone text)
returns text
language plpgsql
stable
set search_path = ''
as $$
begin
  perform now() at time zone p_timezone;
  return p_timezone;
exception when invalid_parameter_value then
  return 'Asia/Tokyo';
end;
$$;
comment on function private.timezone_or_default(text) is
  'The time zone, or Asia/Tokyo (the default of operator.timezone) if Postgres does not know it.';
revoke execute on function private.timezone_or_default(text) from public, anon, authenticated;

-- As in 20270306100000_listed_in_search.sql, without what has ended.
drop function private.search_scope(uuid);
create function private.search_scope(p_operator_id uuid)
returns table (trip_id uuid, pattern_id uuid, route_id uuid, calendar_id uuid, shown_until timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  with listed as materialized (
    select o.id, z.timezone, (now() at time zone z.timezone)::date as today
      from public.operator o
     cross join lateral (select private.timezone_or_default(o.timezone) as timezone) z
     where o.id = p_operator_id
       and o.listed_in_search
  ), calendar as materialized (
    -- The last day it can run: an extra day may be after its end. The cap
    -- keeps far dates within what a timestamp can hold.
    select c.id, least(greatest(c.end_date, e.last_day), date '9999-12-01') as last_day
      from public.service_calendar c
      left join lateral (
        select max(ce.end_date) as last_day
          from public.calendar_exception ce
         where ce.operator_id = c.operator_id and ce.calendar_id = c.id and ce.type = 'added') e on true
     where c.operator_id = p_operator_id
  )
  select s.trip_id, s.pattern_id, s.route_id, s.calendar_id, (c.last_day + 2)::timestamp at time zone l.timezone
    from listed l
   cross join lateral private.gtfs_export_scope(l.id) s
    join public.route r on r.id = s.route_id
    join calendar c on c.id = s.calendar_id
   where not r.hide_from_search
     and c.last_day + 1 >= l.today
$$;
comment on function private.search_scope(uuid) is
  'The trips of an Office operator that the rider app''s search shows (server#113), until shown_until: the end of the day after the last day of their calendar (server#525). Whatever is not in here must not be in any area file.';

-- Only the engine (a role that bypasses RLS) runs it.
revoke execute on function private.search_scope(uuid) from public, anon, authenticated;
