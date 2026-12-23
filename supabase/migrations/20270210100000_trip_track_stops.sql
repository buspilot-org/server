-- A trip track that is built again keeps its stops (server#359).
--
-- private.archive_trip_track() looked up the stop of each stop event in the
-- current pattern, by sequence. When positions arrive late, the hourly job
-- builds the track again; if an editor had added, removed or moved a stop in
-- between, the times moved to other stops. A rebuild now keeps the stop of
-- each sequence from the first build, like the vehicle and the time window.
--
-- Only the stop lookup changes; the rest of the function is as in
-- 20261203110000_positions.sql. Tracks already stored are not changed.

create or replace function private.archive_trip_track(p_trip_instance_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  ti public.trip_instance;
  v_vehicle uuid;
  v_started timestamptz;
  v_name text;
  v_shift uuid;
  v_ended timestamptz;
  v_count integer;
  v_line extensions.geometry;
  v_stops jsonb;
  v_built jsonb;
begin
  select * into ti from public.trip_instance where id = p_trip_instance_id;
  if not found or ti.status not in ('completed', 'cancelled') or ti.started_at is null or ti.vehicle_id is null then
    return;
  end if;
  -- A rebuild keeps the window and vehicle of the first build (staff may
  -- change the trip later, or end it without ended_at: now() would keep
  -- growing the window).
  select tt.vehicle_id, tt.started_at, tt.ended_at, tt.stops into v_vehicle, v_started, v_ended, v_built
    from public.trip_track tt where tt.trip_instance_id = ti.id;
  if not found then
    v_vehicle := ti.vehicle_id;
    v_started := ti.started_at;
    v_ended := greatest(coalesce(ti.ended_at, now()), ti.started_at);
  elsif v_vehicle is null then
    return;  -- the vehicle was deleted: nothing to build from
  end if;

  select v.name into v_name from public.vehicle v where v.id = v_vehicle;

  -- The shift whose phone sent most of the trip's positions; without any,
  -- the shift open on the vehicle when the trip ran (the latest that overlaps).
  select rp.shift_id into v_shift
    from public.recent_position rp
   where rp.vehicle_id = v_vehicle
     and rp.fix_time between v_started and v_ended
     and rp.shift_id is not null
   group by rp.shift_id
   order by count(*) desc, max(rp.fix_time) desc
   limit 1;
  if v_shift is null then
    select s.id into v_shift
      from public.shift s
     where s.operator_id = ti.operator_id
       and s.vehicle_id = v_vehicle
       and s.started_at <= v_ended
       and (s.ended_at is null or s.ended_at >= v_started)
     order by s.started_at desc
     limit 1;
  end if;

  select count(*)::integer,
         extensions.st_makeline(
           extensions.st_setsrid(
             extensions.st_makepointm(
               extensions.st_x(rp.location::extensions.geometry),
               extensions.st_y(rp.location::extensions.geometry),
               extract(epoch from rp.fix_time)),
             4326)
           order by rp.fix_time)
    into v_count, v_line
    from public.recent_position rp
   where rp.vehicle_id = v_vehicle
     and rp.fix_time between v_started and v_ended;

  if v_count < 2 then
    v_line := null;
  else
    -- preserveCollapsed: a bus that stood still keeps a line, not null.
    v_line := extensions.st_simplify(v_line, private.trip_track_tolerance(), true);
  end if;

  -- A rebuild also keeps which stop each sequence was: the pattern may have
  -- been edited since, and its sequences can mean other stops now.
  select coalesce(jsonb_agg(jsonb_build_object(
           'sequence', se.stop_sequence,
           'stop_id', case when b.stop is not null then b.stop -> 'stop_id'
                           else to_jsonb(coalesce(tis.stop_id, ps.stop_id)) end,
           'state', se.state,
           'arrived_at', se.arrived_at,
           'departed_at', se.departed_at,
           'passed_at', se.passed_at)
           order by se.stop_sequence), '[]'::jsonb)
    into v_stops
    from public.stop_event se
    left join public.trip_instance_stop tis
      on tis.trip_instance_id = se.trip_instance_id and tis.stop_sequence = se.stop_sequence
    left join public.pattern_stop ps
      on ps.pattern_id = ti.pattern_id and ps.stop_sequence = se.stop_sequence
    left join lateral (
      select e as stop from jsonb_array_elements(v_built) e
       where (e ->> 'sequence')::integer = se.stop_sequence
       limit 1) b on true
   where se.trip_instance_id = ti.id;

  insert into public.trip_track
    (operator_id, trip_instance_id, kind, service_date, route_id, pattern_id, title, status,
     vehicle_id, vehicle_name, shift_id, started_at, ended_at, track, position_count, stops)
  values
    (ti.operator_id, ti.id, ti.kind, ti.service_date, ti.route_id, ti.pattern_id, ti.title, ti.status,
     v_vehicle, coalesce(v_name, ''), v_shift, v_started, v_ended, v_line, v_count, v_stops)
  -- Only what positions and stop events change; the trip's copies, vehicle,
  -- window and stop per sequence stay as first built.
  on conflict (trip_instance_id) do update set
    status = excluded.status,
    shift_id = excluded.shift_id,
    track = excluded.track,
    position_count = excluded.position_count,
    stops = excluded.stops,
    built_at = now();
end;
$$;
