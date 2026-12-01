-- Saving a pattern's stops (server#75), and trip instances that follow the
-- edit (server#76).
--
-- 1. public.save_pattern_stops: Office's route editor saves a pattern's
--    name and its whole stop list in one call, so one transaction. A failed
--    save changes nothing, and the deferred checks at commit (follows:
--    20261211100000_stop_follows.sql, stop events below) see only the final
--    list, never a half-edited one.
--
-- 2. While a trip of the pattern runs (trip_instance.status = 'active'), the
--    stops it has keep their numbers: removing, renumbering or changing the
--    stop of a row is refused (55006 object_in_use). Times can change, and
--    stops can be added after the last one (new numbers). A running trip
--    keeps the list it started with; the engine's stop events, ETAs and
--    alert log count stops by stop_sequence.
--
-- 3. At commit of a change to a pattern's stops, trip instances of the
--    pattern that have not started (status 'planned') get their stop events
--    rebuilt from pattern_stop (all 'upcoming'), and their alert log and
--    last confirmed stop are cleared. Running ones get stop events for added
--    stops. Completed and cancelled instances keep their history.
--
-- Rider follows are anchored on the stop (server#73): renumbering does not
-- touch them. A follow ends or narrows (follow_notice) only when its stop
-- leaves the pattern, checked at commit by private.reconcile_follows.

-- -----------------------------------------------------------------------------
-- 2. No renumbering under a running trip
-- -----------------------------------------------------------------------------

create function private.pattern_stop_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    -- A new stop is fine after the last stop a running trip has, not before
    -- it (a number in a gap, or below the first).
    if exists (
         select 1
           from public.trip_instance ti
           join public.stop_event se on se.trip_instance_id = ti.id
          where ti.pattern_id = new.pattern_id and ti.status = 'active'
            and se.stop_sequence >= new.stop_sequence) then
      raise exception 'a trip of this pattern is running: a stop can only be added after its last stop'
        using errcode = 'object_in_use',
              hint = 'Times can change, and stops can be added after the last one.';
    end if;
    return new;
  end if;
  if tg_op = 'UPDATE'
     and new.pattern_id = old.pattern_id and new.stop_sequence = old.stop_sequence and new.stop_id = old.stop_id then
    return new;
  end if;
  -- Best effort: a trip that starts after this check but before the save
  -- commits is not seen (the engine locks the trip row when it starts; the
  -- stop-event sync at commit then skips it as no longer planned).
  if exists (select 1 from public.trip_instance ti where ti.pattern_id = old.pattern_id and ti.status = 'active')
     -- Not when the pattern itself is being deleted (cascade from the
     -- pattern or its route; the running instance goes with it).
     and exists (select 1 from public.trip_pattern p where p.id = old.pattern_id) then
    raise exception 'a trip of this pattern is running: its stops cannot be removed, renumbered or replaced until it ends'
      using errcode = 'object_in_use',
            hint = 'Times can change, and stops can be added after the last one.';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

create trigger pattern_stop_guard
  before insert or update of pattern_id, stop_sequence, stop_id or delete on public.pattern_stop
  for each row execute function private.pattern_stop_guard();

-- The guard and the sync below look up the planned and running trips of a
-- pattern; trip_instance had no index on pattern_id.
create index trip_instance_pattern_open_idx on public.trip_instance (pattern_id)
  where status in ('planned', 'active');

-- -----------------------------------------------------------------------------
-- 3. Stop events follow the pattern
-- -----------------------------------------------------------------------------

-- Brings the stop events of the pattern's trip instances in line with its
-- stops. Idempotent and cheap when nothing is stale, so the row-level
-- trigger below may call it once per changed row.
--
-- planned: rebuilt (delete, then one 'upcoming' event per pattern stop)
--   when any event is for a number the pattern no longer has, a pattern
--   stop has no event, an event has a state or ETA (a released live trip),
--   or the instance has an alert log or a last confirmed stop. After a
--   reorder the numbers are the same and all events are 'upcoming' without
--   ETA: they are equal to rebuilt ones, so nothing is written. Instances
--   without any stop event (a live trip on a pattern: the engine makes them
--   when it starts) are left alone.
-- active: an event for each added stop ('upcoming'); nothing is removed
--   (the guard above refuses that).
create function private.sync_pattern_stop_events(p_pattern_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if not exists (select 1 from public.trip_pattern p where p.id = p_pattern_id) then
    return;
  end if;

  for v_id in
    select ti.id
      from public.trip_instance ti
     where ti.pattern_id = p_pattern_id
       and ti.status = 'planned'
       and exists (select 1 from public.stop_event se where se.trip_instance_id = ti.id)
       and (
         ti.last_confirmed_stop_sequence is not null
         or exists (select 1 from public.alert_delivery ad where ad.trip_instance_id = ti.id)
         or exists (
           select 1 from public.stop_event se
            where se.trip_instance_id = ti.id
              and (se.state <> 'upcoming' or se.eta is not null
                   or not exists (select 1 from public.pattern_stop ps
                                   where ps.pattern_id = p_pattern_id and ps.stop_sequence = se.stop_sequence)))
         or exists (
           select 1 from public.pattern_stop ps
            where ps.pattern_id = p_pattern_id
              and not exists (select 1 from public.stop_event se
                               where se.trip_instance_id = ti.id and se.stop_sequence = ps.stop_sequence))
       )
     order by ti.id
     -- The engine starts a trip by updating this row: it waits for this
     -- transaction, and a trip that started meanwhile is skipped (the lock
     -- re-checks the status).
     for update of ti
  loop
    delete from public.stop_event se where se.trip_instance_id = v_id;
    insert into public.stop_event (operator_id, trip_instance_id, stop_sequence)
    select ti.operator_id, ti.id, ps.stop_sequence
      from public.trip_instance ti
      join public.pattern_stop ps on ps.pattern_id = p_pattern_id
     where ti.id = v_id;
    delete from public.alert_delivery ad where ad.trip_instance_id = v_id;
    update public.trip_instance set last_confirmed_stop_sequence = null
     where id = v_id and last_confirmed_stop_sequence is not null;
  end loop;

  insert into public.stop_event (operator_id, trip_instance_id, stop_sequence)
  select ti.operator_id, ti.id, ps.stop_sequence
    from public.trip_instance ti
    join public.pattern_stop ps on ps.pattern_id = p_pattern_id
   where ti.pattern_id = p_pattern_id
     and ti.status = 'active'
     and exists (select 1 from public.stop_event se where se.trip_instance_id = ti.id)
  on conflict do nothing;
end;
$$;

create function private.sync_pattern_stop_events_trigger()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op <> 'INSERT' then
    perform private.sync_pattern_stop_events(old.pattern_id);
  end if;
  if tg_op = 'INSERT' or (tg_op = 'UPDATE' and new.pattern_id <> old.pattern_id) then
    perform private.sync_pattern_stop_events(new.pattern_id);
  end if;
  return null;
end;
$$;

-- At commit, so a save in several statements (the RPC below parks rows on
-- spare numbers first) is judged by its final list. Times only: no change.
create constraint trigger sync_pattern_stop_events
  after insert or update of pattern_id, stop_sequence, stop_id or delete on public.pattern_stop
  deferrable initially deferred
  for each row execute function private.sync_pattern_stop_events_trigger();

-- -----------------------------------------------------------------------------
-- 1. Save a pattern's stops in one call
-- -----------------------------------------------------------------------------

-- p_pattern_id  the pattern; null creates one on p_route_id.
-- p_route_id    the route of a new pattern; for an existing one null or its
--               own route (a pattern does not move to another route here).
-- p_name        the pattern's name (trimmed); null keeps it. Required for a
--               new pattern.
-- p_loaded_updated_at  optional: trip_pattern.updated_at as loaded; if the
--               pattern was saved since (this RPC or a name change), the save
--               is refused (40001) instead of applying numbers that now mean
--               other rows.
-- p_stops       the new list in order, at least two entries:
--               [{"stop_sequence": 3 | null, "stop_id": "…",
--                 "arrival_offset": 0, "departure_offset": 60}, …]
--               stop_sequence is the number the row had when the list was
--               loaded (null for a stop added now); each at most once.
--               Offsets are seconds from the trip's start.
--
-- The rows of the new list get the numbers 1, 2, 3 … in order. A listed
-- row keeps its dist_along_shape if its stop is unchanged (null for a new
-- or replaced stop). Rows of the pattern not listed are deleted.
--
-- Runs as the caller: the "editors write" policies decide. Errors:
--   40001  p_loaded_updated_at given and the pattern changed since
--   22023  p_stops is not a list of at least two stops, a stop_sequence is
--          listed twice or the pattern has no such row (reload and retry),
--          a missing name, or a route that is not the pattern's
--   P0002  pattern, route or stop not found (or not visible)
--   42501  the caller may not edit the pattern or the route
--   55006  a trip of the pattern is running and the save would remove,
--          renumber or replace one of its stops, or add one before its last
--          stop (times and stops added at the end are fine)
--   23514  a row breaks a table check (departure before arrival, a
--          negative arrival)
-- Any error rolls the whole save back. Returns the pattern's id.
create function public.save_pattern_stops(
  p_pattern_id uuid,
  p_route_id uuid,
  p_name text,
  p_stops jsonb,
  p_loaded_updated_at timestamptz default null
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_id uuid := p_pattern_id;
  v_operator_id uuid;
  v_route_id uuid;
  v_name text;
  v_old_name text;
  v_updated_at timestamptz;
  v_from integer[];
  v_stop uuid[];
  v_arr integer[];
  v_dep integer[];
  v_n integer;
  v_top integer;
begin
  if jsonb_typeof(p_stops) is distinct from 'array'
     or exists (select 1 from jsonb_array_elements(p_stops) e
                 where jsonb_typeof(e) <> 'object'
                    or jsonb_typeof(e -> 'stop_id') is distinct from 'string'
                    or (e ->> 'stop_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                    or jsonb_typeof(e -> 'arrival_offset') is distinct from 'number'
                    or (e ->> 'arrival_offset') !~ '^-?[0-9]{1,9}$'
                    or jsonb_typeof(e -> 'departure_offset') is distinct from 'number'
                    or (e ->> 'departure_offset') !~ '^-?[0-9]{1,9}$'
                    or coalesce(jsonb_typeof(e -> 'stop_sequence'), 'null') not in ('number', 'null')
                    or (jsonb_typeof(e -> 'stop_sequence') = 'number' and (e ->> 'stop_sequence') !~ '^[0-9]{1,9}$')) then
    raise exception 'p_stops must be a list of {stop_sequence (integer or null), stop_id (uuid), arrival_offset, departure_offset (integers)}'
      using errcode = 'invalid_parameter_value';
  end if;
  select array_agg((e ->> 'stop_sequence')::integer order by o),
         array_agg((e ->> 'stop_id')::uuid order by o),
         array_agg((e ->> 'arrival_offset')::integer order by o),
         array_agg((e ->> 'departure_offset')::integer order by o)
    into v_from, v_stop, v_arr, v_dep
    from jsonb_array_elements(p_stops) with ordinality as x (e, o);
  v_n := coalesce(cardinality(v_stop), 0);
  if v_n < 2 then
    raise exception 'a pattern needs at least two stops' using errcode = 'invalid_parameter_value';
  end if;
  if (select count(f) <> count(distinct f) from unnest(v_from) f) then
    raise exception 'a stop_sequence is listed twice' using errcode = 'invalid_parameter_value';
  end if;
  v_name := nullif(btrim(p_name), '');
  if p_name is not null and v_name is null then
    raise exception 'the name is empty' using errcode = 'invalid_parameter_value';
  end if;

  if v_id is null then
    if v_name is null or p_route_id is null then
      raise exception 'a new pattern needs a route and a name' using errcode = 'invalid_parameter_value';
    end if;
    select r.operator_id into v_operator_id from public.route r where r.id = p_route_id;
    if v_operator_id is null then
      raise exception 'route not found' using errcode = 'no_data_found';
    end if;
    -- RLS (editors write) refuses this with 42501 for anyone else.
    insert into public.trip_pattern (operator_id, route_id, name)
    values (v_operator_id, p_route_id, v_name)
    returning id into v_id;
  else
    -- Locks the pattern, so two saves of it run one after the other. FOR
    -- UPDATE sees only rows the caller may update.
    select p.operator_id, p.route_id, p.name, p.updated_at into v_operator_id, v_route_id, v_old_name, v_updated_at
      from public.trip_pattern p where p.id = v_id
       for update;
    if v_operator_id is null then
      if exists (select 1 from public.trip_pattern p where p.id = v_id) then
        raise exception 'not allowed to edit this pattern' using errcode = 'insufficient_privilege';
      end if;
      raise exception 'pattern not found' using errcode = 'no_data_found';
    end if;
    if p_loaded_updated_at is not null and p_loaded_updated_at <> v_updated_at then
      raise exception 'the pattern changed since it was loaded' using errcode = 'serialization_failure',
        hint = 'Reload the pattern and edit again.';
    end if;
    if p_route_id is not null and p_route_id <> v_route_id then
      raise exception 'the pattern belongs to another route' using errcode = 'invalid_parameter_value';
    end if;
    if exists (select 1 from unnest(v_from) f
                where f is not null
                  and not exists (select 1 from public.pattern_stop ps where ps.pattern_id = v_id and ps.stop_sequence = f)) then
      raise exception 'a stop_sequence is not on the pattern (it changed since it was loaded)'
        using errcode = 'invalid_parameter_value';
    end if;
  end if;
  if p_pattern_id is null and exists (select 1 from unnest(v_from) f where f is not null) then
    raise exception 'a new pattern has no stop_sequence yet' using errcode = 'invalid_parameter_value';
  end if;
  if exists (select 1 from unnest(v_stop) s
              where not exists (select 1 from public.stop st where st.id = s and st.operator_id = v_operator_id)) then
    raise exception 'stop not found' using errcode = 'no_data_found';
  end if;

  if p_pattern_id is not null then
    -- Rows not on the new list.
    delete from public.pattern_stop ps
     where ps.pattern_id = v_id
       and ps.stop_sequence <> all(array(select f from unnest(v_from) f where f is not null));

    -- Kept rows whose number changes: first to spare numbers above every
    -- number in use, then to the new one (the primary key allows no two rows
    -- on one number at any moment).
    select greatest(coalesce(max(ps.stop_sequence), 0), v_n) into v_top
      from public.pattern_stop ps where ps.pattern_id = v_id;
    update public.pattern_stop ps set stop_sequence = v_top + m.k
      from (select x.f, row_number() over (order by x.t) as k
              from unnest(v_from) with ordinality as x (f, t)
             where x.f is not null and x.f <> x.t) m
     where ps.pattern_id = v_id and ps.stop_sequence = m.f;
    update public.pattern_stop ps set stop_sequence = m.t
      from (select x.t, row_number() over (order by x.t) as k
              from unnest(v_from) with ordinality as x (f, t)
             where x.f is not null and x.f <> x.t) m
     where ps.pattern_id = v_id and ps.stop_sequence = v_top + m.k;

    -- Kept rows: only what changed (stop_id is watched by triggers).
    update public.pattern_stop ps set stop_id = x.s, dist_along_shape = null
      from unnest(v_from, v_stop) with ordinality as x (f, s, t)
     where ps.pattern_id = v_id and ps.stop_sequence = x.t and x.f is not null
       and ps.stop_id <> x.s;
    update public.pattern_stop ps set arrival_offset = x.a, departure_offset = x.d
      from unnest(v_from, v_arr, v_dep) with ordinality as x (f, a, d, t)
     where ps.pattern_id = v_id and ps.stop_sequence = x.t and x.f is not null
       and (ps.arrival_offset, ps.departure_offset) is distinct from (x.a, x.d);
  end if;

  insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
  select v_operator_id, v_id, x.t, x.s, x.a, x.d
    from unnest(v_from, v_stop, v_arr, v_dep) with ordinality as x (f, s, a, d, t)
   where x.f is null
   order by x.t;

  if p_pattern_id is not null then
    -- The name, and updated_at for p_loaded_updated_at.
    update public.trip_pattern p set name = coalesce(v_name, p.name), updated_at = now() where p.id = v_id;
  end if;
  return v_id;
end;
$$;

comment on function public.save_pattern_stops(uuid, uuid, text, jsonb, timestamptz) is
  'Office route editor (server#75): save a pattern''s name and stop list in one transaction. Returns the pattern id.';

revoke execute on function public.save_pattern_stops(uuid, uuid, text, jsonb, timestamptz) from public, anon;
grant execute on function public.save_pattern_stops(uuid, uuid, text, jsonb, timestamptz) to authenticated;

revoke execute on function
  private.pattern_stop_guard(),
  private.sync_pattern_stop_events(uuid),
  private.sync_pattern_stop_events_trigger()
  from public, anon, authenticated;
