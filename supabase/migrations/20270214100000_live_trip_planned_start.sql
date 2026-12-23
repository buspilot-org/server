-- A planned start for live trips on a pattern (server#355).
--
-- A live trip that follows a route's pattern (server#354), e.g. an extra
-- run, had no planned time. By the engine's precedence rules it yielded to
-- the scheduled trips of its vehicle, so an extra run at 07:30 was counted
-- for the scheduled trip at 07:45, and the 07:45 run for the extra trip.
--
-- trip_instance.planned_start is used like a scheduled trip's start time
-- (engine/README.md, "Live trips"): the engine starts the trip whose planned
-- start is nearest, and riders get planned times per stop (planned start
-- plus the pattern's offsets) and a delay. null: as before.
--
-- save_live_trip gets p_planned_start: null keeps the saved value (so
-- callers that do not know it keep working), -infinity removes it, only for
-- trips on a pattern. Without p_service_date a new trip is on the planned
-- start's day. Refused: a planned start on another day than the trip's
-- service date, before its earliest start (not_before), or not before
-- visible_until.
--
-- Deploy order: an engine from before this migration ignores the column. An
-- engine that knows it needs the column: until the migration is applied, its
-- loads of trips fail and are tried again.

alter table public.trip_instance
  add column planned_start timestamptz,
  add constraint trip_instance_planned_start_pattern check (
    planned_start is null or (kind = 'live' and pattern_id is not null and isfinite(planned_start))
  );

comment on column public.trip_instance.planned_start is
  'Live trips on a pattern: when the trip should start; the pattern''s offsets count from it, as from trip.start_time (null: no planned times). Set with save_live_trip(p_planned_start) (server#355).';

-- Riders may read it, as the times of planned stops.
grant select (planned_start) on public.trip_instance to anon, authenticated;

-- As in 20270119100000_end_trip_early.sql, plus planned_start at the end.
create or replace view public.staff_trip_instance
with (security_barrier = true)
as
select
  ti.id, ti.operator_id, ti.service_date, ti.kind, ti.trip_id, ti.pattern_id,
  ti.route_id, ti.vehicle_id, ti.status, ti.started_by, ti.progress_m,
  ti.progress_at, ti.last_confirmed_stop_sequence, ti.off_route_since,
  ti.title, ti.visible_until, ti.started_at, ti.ended_at, ti.created_at,
  ti.updated_at, ti.not_before, ti.run, ti.ended_by, ti.end_reason, ti.planned_start
from public.trip_instance ti
where private.trip_instance_access(ti.id) = 3;

-- The engine's change log (20270201100000_engine_change_log.sql) lists the
-- columns it sends. A column list is changed by taking the table out and
-- adding it again; in one transaction, so no change is missed.
alter publication buspilot_engine drop table public.trip_instance;
alter publication buspilot_engine add table public.trip_instance (
    id, operator_id, service_date, kind, trip_id, pattern_id, route_id, vehicle_id, status, started_by,
    progress_m, progress_at, last_confirmed_stop_sequence, off_route_since, title, visible_until,
    started_at, ended_at, created_at, not_before, run,
    planned_start
  );

-- Riders see the planned start, so a change of it is notified as one of the
-- other columns the live API shows (needed while the change log is off or
-- down). Otherwise as in 20270120100000_live_trip_instance_ids.sql.
drop trigger notify_live_change_update on public.trip_instance;
create trigger notify_live_change_update
  after update on public.trip_instance
  for each row
  when (
    old.status is distinct from new.status
    or old.visible_until is distinct from new.visible_until
    or old.vehicle_id is distinct from new.vehicle_id
    or old.trip_id is distinct from new.trip_id
    or old.started_at is distinct from new.started_at
    or old.service_date is distinct from new.service_date
    or old.ended_at is distinct from new.ended_at
    or old.route_id is distinct from new.route_id
    or old.pattern_id is distinct from new.pattern_id
    or old.title is distinct from new.title
    or old.kind is distinct from new.kind
    or old.planned_start is distinct from new.planned_start
  )
  execute function private.notify_live_trip_instance();

drop function public.save_live_trip(uuid, uuid, jsonb, uuid, uuid, timestamptz, date, jsonb, jsonb, timestamptz, uuid);

-- As in 20270208100000_live_trip_pattern.sql, plus p_planned_start (see above).
create function public.save_live_trip(
  p_trip_id uuid default null,
  p_operator_id uuid default null,
  p_title jsonb default null,
  p_vehicle_id uuid default null,
  p_route_id uuid default null,
  p_visible_until timestamptz default null,
  p_service_date date default null,
  p_stops jsonb default null,
  p_audiences jsonb default null,
  p_not_before timestamptz default null,
  p_pattern_id uuid default null,
  p_planned_start timestamptz default null
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  -- The staff view's row type, so `select v.* into v_trip` below matches it
  -- whatever the order of the view's columns.
  v_trip public.staff_trip_instance;
  v_id uuid;
  v_operator_id uuid;
  v_pattern_route uuid;
  v_pattern_shape uuid;
  v_route_active boolean;
begin
  if (select auth.uid()) is null then
    raise exception 'not signed in' using errcode = 'insufficient_privilege';
  end if;
  if p_title is null then
    raise exception 'a live trip needs a title' using errcode = 'not_null_violation';
  end if;

  -- Input lists: arrays of objects with the required keys, no duplicates.
  if p_stops is not null then
    if jsonb_typeof(p_stops) <> 'array' then
      raise exception 'p_stops must be a JSON array' using errcode = 'invalid_parameter_value';
    end if;
    if exists (
      select 1 from jsonb_to_recordset(p_stops) as x(stop_id uuid, stop_sequence integer)
       where x.stop_id is null or x.stop_sequence is null
    ) then
      raise exception 'every planned stop needs stop_id and stop_sequence' using errcode = 'invalid_parameter_value';
    end if;
    if exists (
      select 1 from jsonb_to_recordset(p_stops) as x(stop_sequence integer)
       group by x.stop_sequence having count(*) > 1
    ) then
      raise exception 'stop_sequence must be unique within the trip' using errcode = 'invalid_parameter_value';
    end if;
  end if;
  if p_audiences is not null then
    if jsonb_typeof(p_audiences) <> 'array' then
      raise exception 'p_audiences must be a JSON array' using errcode = 'invalid_parameter_value';
    end if;
    if exists (
      select 1 from jsonb_to_recordset(p_audiences) as a(audience_id uuid)
       where a.audience_id is null
    ) then
      raise exception 'every audience needs audience_id' using errcode = 'invalid_parameter_value';
    end if;
    if exists (
      select 1 from jsonb_to_recordset(p_audiences) as a(audience_id uuid)
       group by a.audience_id having count(*) > 1
    ) then
      raise exception 'each audience may be given once' using errcode = 'invalid_parameter_value';
    end if;
  end if;

  if p_pattern_id is not null and jsonb_array_length(coalesce(p_stops, '[]'::jsonb)) > 0 then
    raise exception 'planned stops are for live trips without a pattern' using errcode = 'check_violation';
  end if;

  if p_not_before = 'infinity'::timestamptz then
    raise exception 'p_not_before must be a time (or -infinity to remove it)' using errcode = 'invalid_parameter_value';
  end if;
  if p_planned_start = 'infinity'::timestamptz then
    raise exception 'p_planned_start must be a time (or -infinity to remove it)' using errcode = 'invalid_parameter_value';
  end if;

  if p_trip_id is null then
    if p_pattern_id is null and p_planned_start > '-infinity'::timestamptz then
      raise exception 'a planned start is for live trips on a pattern; planned stops have their own times'
        using errcode = 'check_violation';
    end if;
    if p_operator_id is null then
      raise exception 'p_operator_id is required for a new trip' using errcode = 'not_null_violation';
    end if;
    v_operator_id := p_operator_id;
    if p_pattern_id is not null then
      -- An archived pattern is refused by the insert (pattern_in_use_guard).
      select p.route_id, p.shape_id, r.active into v_pattern_route, v_pattern_shape, v_route_active
        from public.trip_pattern p
        join public.route r on r.id = p.route_id
       where p.id = p_pattern_id and p.operator_id = v_operator_id;
      if not found then
        raise exception 'the pattern is not a pattern of this operator' using errcode = 'foreign_key_violation';
      end if;
      if p_route_id is not null and p_route_id <> v_pattern_route then
        raise exception 'this live trip follows a pattern; its route comes from the pattern'
          using errcode = 'check_violation';
      end if;
      if (select count(*) from public.pattern_stop ps where ps.pattern_id = p_pattern_id) < 2 then
        raise exception 'the pattern needs at least two stops' using errcode = 'invalid_parameter_value';
      end if;
      -- The engine follows the bus along the shape and skips the pattern without one.
      if v_pattern_shape is null then
        raise exception 'the pattern has no shape' using errcode = 'invalid_parameter_value';
      end if;
      if not v_route_active then
        raise exception 'the route of the pattern is not active' using errcode = 'invalid_parameter_value';
      end if;
    end if;
    -- Made here and inserted without RETURNING: the select policy would not
    -- see the new row within the same statement.
    v_id := gen_random_uuid();
    -- RLS ("staff start trips") checks the caller against operator and
    -- vehicle.
    insert into public.trip_instance (
      id, operator_id, service_date, kind, started_by, title, vehicle_id, pattern_id, route_id, visible_until, not_before,
      planned_start
    ) values (
      v_id,
      v_operator_id,
      coalesce(
        p_service_date,
        -- The planned start's day, else today.
        (select (coalesce(nullif(p_planned_start, '-infinity'::timestamptz), now()) at time zone o.timezone)::date
           from public.operator o where o.id = v_operator_id),
        current_date
      ),
      'live',
      'driver',
      p_title,
      p_vehicle_id,
      p_pattern_id,
      coalesce(v_pattern_route, p_route_id),
      p_visible_until,
      nullif(p_not_before, '-infinity'::timestamptz),
      nullif(p_planned_start, '-infinity'::timestamptz)
    );
  else
    -- Locks the trip against a concurrent save. Only rows the caller may
    -- update are found (RLS "staff update trips"; riders and other drivers
    -- find nothing). The lock names no column: the API roles cannot select
    -- trip_instance.vehicle_id (server#87); the row is then read from the
    -- staff view, which shows it to the same staff.
    perform 1
      from public.trip_instance ti
     where ti.id = p_trip_id
       for update;
    if found then
      select v.* into v_trip
        from public.staff_trip_instance v
       where v.id = p_trip_id;
    end if;
    if v_trip.id is null or not private.staff_trip_access(v_trip.operator_id, v_trip.vehicle_id, v_trip.trip_id) then
      raise exception 'live trip not found or not allowed' using errcode = 'insufficient_privilege';
    end if;
    if v_trip.kind <> 'live' then
      raise exception 'only live trips are saved with save_live_trip' using errcode = 'check_violation';
    end if;
    if p_operator_id is not null and p_operator_id <> v_trip.operator_id then
      raise exception 'the trip belongs to another operator' using errcode = 'invalid_parameter_value';
    end if;
    if p_pattern_id is not null and p_pattern_id is distinct from v_trip.pattern_id then
      raise exception 'the pattern of a live trip cannot change; make a new trip' using errcode = 'check_violation';
    end if;
    if v_trip.pattern_id is not null then
      if p_route_id is not null and p_route_id is distinct from v_trip.route_id then
        raise exception 'this live trip follows a pattern; its route comes from the pattern'
          using errcode = 'check_violation';
      end if;
      p_route_id := v_trip.route_id;
    elsif p_planned_start > '-infinity'::timestamptz then
      raise exception 'a planned start is for live trips on a pattern; planned stops have their own times'
        using errcode = 'check_violation';
    end if;
    v_id := p_trip_id;
    v_operator_id := v_trip.operator_id;
  end if;

  -- 1. Audiences added or changed (before anything can take access away).
  -- Statement triggers on these tables (follower re-check over all
  -- subscriptions, engine notification) fire even when no row changes, so
  -- statements with nothing to do are skipped here and below.
  if p_audiences is not null then
    if exists (
      select 1 from jsonb_to_recordset(p_audiences) as a(audience_id uuid)
       where not exists (
         select 1 from public.trip_instance_audience tia
          where tia.trip_instance_id = v_id and tia.audience_id = a.audience_id
       )
    ) then
      insert into public.trip_instance_audience (operator_id, trip_instance_id, audience_id, can_see_map)
      select v_operator_id, v_id, a.audience_id, coalesce(a.can_see_map, false)
        from jsonb_to_recordset(p_audiences) as a(audience_id uuid, can_see_map boolean)
       where not exists (
         select 1 from public.trip_instance_audience tia
          where tia.trip_instance_id = v_id and tia.audience_id = a.audience_id
       );
    end if;
    if exists (
      select 1
        from public.trip_instance_audience tia
        join jsonb_to_recordset(p_audiences) as a(audience_id uuid, can_see_map boolean)
          on a.audience_id = tia.audience_id
       where tia.trip_instance_id = v_id
         and tia.can_see_map is distinct from coalesce(a.can_see_map, false)
    ) then
      update public.trip_instance_audience tia
         set can_see_map = coalesce(a.can_see_map, false)
        from jsonb_to_recordset(p_audiences) as a(audience_id uuid, can_see_map boolean)
       where tia.trip_instance_id = v_id
         and tia.audience_id = a.audience_id
         and tia.can_see_map is distinct from coalesce(a.can_see_map, false);
    end if;
  end if;

  -- 2. Planned stops.
  if p_stops is not null then
    -- The stop FK is deferred (checked at commit); check here for a clear,
    -- immediate error.
    if exists (
      select 1 from jsonb_to_recordset(p_stops) as x(stop_id uuid)
       where not exists (
         select 1 from public.stop s where s.id = x.stop_id and s.operator_id = v_operator_id
       )
    ) then
      raise exception 'planned stop is not a stop of this operator' using errcode = 'foreign_key_violation';
    end if;

    -- Removed, or given another stop: delete (their followers go by cascade,
    -- their stop events with them; refused once the bus reached the stop).
    delete from public.trip_instance_stop tis
     where tis.trip_instance_id = v_id
       and not exists (
         select 1 from jsonb_to_recordset(p_stops) as x(stop_id uuid, stop_sequence integer)
          where x.stop_sequence = tis.stop_sequence and x.stop_id = tis.stop_id
       );

    insert into public.trip_instance_stop (
      operator_id, trip_instance_id, stop_sequence, stop_id, planned_arrival, planned_departure
    )
    select v_operator_id, v_id, x.stop_sequence, x.stop_id, x.planned_arrival, x.planned_departure
      from jsonb_to_recordset(p_stops)
        as x(stop_id uuid, stop_sequence integer, planned_arrival timestamptz, planned_departure timestamptz)
     where not exists (
       select 1 from public.trip_instance_stop tis
        where tis.trip_instance_id = v_id and tis.stop_sequence = x.stop_sequence
     );

    update public.trip_instance_stop tis
       set planned_arrival = x.planned_arrival,
           planned_departure = x.planned_departure
      from jsonb_to_recordset(p_stops)
        as x(stop_id uuid, stop_sequence integer, planned_arrival timestamptz, planned_departure timestamptz)
     where tis.trip_instance_id = v_id
       and tis.stop_sequence = x.stop_sequence
       and (tis.planned_arrival is distinct from x.planned_arrival
            or tis.planned_departure is distinct from x.planned_departure);
  end if;

  -- 3. The trip. The route on its own statement and only when it changes:
  -- that update re-checks every live-trip follower (statement trigger).
  if p_trip_id is not null then
    -- Compared with the locked row read above, not in the WHERE clause:
    -- that would need select on vehicle_id.
    if (v_trip.title, v_trip.vehicle_id, v_trip.visible_until, v_trip.service_date, v_trip.not_before, v_trip.planned_start)
       is distinct from (
         p_title, p_vehicle_id, p_visible_until, coalesce(p_service_date, v_trip.service_date),
         case when p_not_before is null then v_trip.not_before else nullif(p_not_before, '-infinity'::timestamptz) end,
         case when p_planned_start is null then v_trip.planned_start else nullif(p_planned_start, '-infinity'::timestamptz) end
       ) then
      update public.trip_instance ti
         set title = p_title,
             vehicle_id = p_vehicle_id,
             visible_until = p_visible_until,
             service_date = coalesce(p_service_date, v_trip.service_date),
             not_before = case when p_not_before is null then v_trip.not_before
                               else nullif(p_not_before, '-infinity'::timestamptz) end,
             planned_start = case when p_planned_start is null then v_trip.planned_start
                                  else nullif(p_planned_start, '-infinity'::timestamptz) end
       where ti.id = v_id;
    end if;
    if v_trip.route_id is distinct from p_route_id then
      update public.trip_instance ti set route_id = p_route_id where ti.id = v_id;
    end if;
  end if;

  -- 3b. The earliest start must leave the trip a window: not after its last
  -- planned stop's time, or without one the end of its service day, nor
  -- after visible_until (as the engine's window, engine/README.md "Live
  -- trips"). Judged on the saved result, so a save that moves the stops
  -- before a kept earliest start is refused too.
  if exists (
    select 1
      from public.trip_instance ti
      join public.operator o on o.id = ti.operator_id
     where ti.id = v_id
       and ti.not_before is not null
       and ti.not_before > least(
             coalesce(
               (select coalesce(tis.planned_arrival, tis.planned_departure)
                  from public.trip_instance_stop tis
                 where tis.trip_instance_id = ti.id
                 order by tis.stop_sequence desc
                 limit 1),
               ((ti.service_date + 1)::timestamp at time zone o.timezone)
             ),
             ti.visible_until
           )
  ) then
    raise exception 'the earliest start is after the end of the trip' using errcode = 'invalid_parameter_value';
  end if;

  -- 3c. The planned start must be one the trip can keep: on its service day
  -- (operator's time zone), not before its earliest start, and while riders
  -- see the trip. Judged on the saved result too.
  if exists (
    select 1
      from public.trip_instance ti
      join public.operator o on o.id = ti.operator_id
     where ti.id = v_id and (ti.planned_start at time zone o.timezone)::date <> ti.service_date
  ) then
    raise exception 'the planned start is not on the day of the trip' using errcode = 'invalid_parameter_value';
  end if;
  if exists (select 1 from public.trip_instance ti where ti.id = v_id and ti.not_before > ti.planned_start) then
    raise exception 'the earliest start is after the planned start' using errcode = 'invalid_parameter_value';
  end if;
  if exists (select 1 from public.trip_instance ti where ti.id = v_id and ti.visible_until <= ti.planned_start) then
    raise exception 'the planned start is after the time riders see the trip' using errcode = 'invalid_parameter_value';
  end if;

  -- 4. Audiences removed: riders who lose the trip with them lose their
  -- subscriptions to it (statement trigger), the others keep them.
  if p_audiences is not null and exists (
    select 1 from public.trip_instance_audience tia
     where tia.trip_instance_id = v_id
       and tia.audience_id not in (
         select a.audience_id from jsonb_to_recordset(p_audiences) as a(audience_id uuid)
       )
  ) then
    delete from public.trip_instance_audience tia
     where tia.trip_instance_id = v_id
       and tia.audience_id not in (
         select a.audience_id from jsonb_to_recordset(p_audiences) as a(audience_id uuid)
       );
  end if;

  return jsonb_build_object(
    'id', v_id,
    'trip', (select to_jsonb(v) from public.staff_trip_instance v where v.id = v_id),
    'stops', coalesce((
      select jsonb_agg(
               jsonb_build_object(
                 'stop_sequence', tis.stop_sequence,
                 'stop_id', tis.stop_id,
                 'planned_arrival', tis.planned_arrival,
                 'planned_departure', tis.planned_departure
               ) order by tis.stop_sequence)
        from public.trip_instance_stop tis
       where tis.trip_instance_id = v_id
    ), '[]'::jsonb),
    'audiences', coalesce((
      select jsonb_agg(
               jsonb_build_object('audience_id', tia.audience_id, 'can_see_map', tia.can_see_map)
               order by tia.audience_id)
        from public.trip_instance_audience tia
       where tia.trip_instance_id = v_id
    ), '[]'::jsonb)
  );
end;
$$;

comment on function public.save_live_trip(uuid, uuid, jsonb, uuid, uuid, timestamptz, date, jsonb, jsonb, timestamptz, uuid, timestamptz) is
  'Creates or updates a live trip with its planned stops, audiences and earliest start in one transaction (caller''s rights: editors, drivers of the vehicle). p_not_before: null keeps it, -infinity removes it. p_pattern_id: a new trip follows this pattern (then no planned stops; its route is the pattern''s). p_planned_start: only on a pattern, when the trip should start; null keeps it, -infinity removes it. Returns the saved trip, stops and audiences.';

revoke execute on function public.save_live_trip(uuid, uuid, jsonb, uuid, uuid, timestamptz, date, jsonb, jsonb, timestamptz, uuid, timestamptz) from public, anon;
grant execute on function public.save_live_trip(uuid, uuid, jsonb, uuid, uuid, timestamptz, date, jsonb, jsonb, timestamptz, uuid, timestamptz) to authenticated;

-- vehicle_trips_today (20261207100000_wrong_bus.sql: which bus has trips
-- left, and when the next starts) knew no times for a live trip on a
-- pattern. Edited in place, so other changes to the function stay.
do $$
declare
  v_def text := pg_get_functiondef('public.vehicle_trips_today(uuid)'::regprocedure);
  v_start constant text := 'else (select min(coalesce(st.planned_departure, st.planned_arrival))';
  v_end constant text := 'else (select max(coalesce(st.planned_arrival, st.planned_departure))';
begin
  if (length(v_def) - length(replace(v_def, v_start, ''))) <> length(v_start)
     or (length(v_def) - length(replace(v_def, v_end, ''))) <> length(v_end) then
    raise exception 'vehicle_trips_today is not as expected: add planned_start by hand';
  end if;
  v_def := replace(v_def, v_start, 'when ti.planned_start is not null then ti.planned_start
             ' || v_start);
  v_def := replace(v_def, v_end, 'when ti.planned_start is not null
             then ti.planned_start + make_interval(secs => coalesce(
                    (select max(ps.arrival_offset) from public.pattern_stop ps where ps.pattern_id = ti.pattern_id), 0))
             ' || v_end);
  execute v_def;
end;
$$;
