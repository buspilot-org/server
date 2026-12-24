-- A bus that drove on without signal after the engine had closed its trip and
-- ended its shift (server#374).
--
-- The engine keeps the positions the phone sends later while they show that
-- the bus was still on its trip (recent_position, phase on_trip, linked to
-- the trip) and moves the shift's end to the last of them
-- (engine/src/core/late.ts). Here the trip's track follows: it is built again
-- with those positions, and its end moves with them. The trip itself, its
-- stop times and everything riders see stay as they were.

-- As in 20270210100000_trip_track_stops.sql, with the end of the track.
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

  -- Late positions of a bus that was still on this trip after its window had
  -- closed (server#374): the track goes on to the last of them.
  v_ended := greatest(v_ended, (
    select max(rp.fix_time) from public.recent_position rp
     where rp.vehicle_id = v_vehicle and rp.fix_time > v_ended
       and rp.trip_instance_id = ti.id and rp.phase = 'on_trip'));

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
  -- start and stop per sequence stay as first built. The end only moves with
  -- late positions of the trip (above).
  on conflict (trip_instance_id) do update set
    status = excluded.status,
    shift_id = excluded.shift_id,
    ended_at = excluded.ended_at,
    track = excluded.track,
    position_count = excluded.position_count,
    stops = excluded.stops,
    built_at = now();
end;
$$;

-- As in 20270204100000_retention_finished_trips.sql, with the positions after
-- the end of the track.
create or replace function private.purge_positions()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_trip record;
begin
  -- Tracks that got positions after they were built (a phone's offline queue
  -- sent after the trip ended): build them again while the positions are here.
  for v_trip in
    select tt.trip_instance_id
      from public.trip_track tt
     where tt.trip_instance_id is not null
       and tt.vehicle_id is not null
       and tt.ended_at > now() - interval '49 hours'
       and exists (select 1 from public.recent_position rp
                    where rp.vehicle_id = tt.vehicle_id
                      and rp.fix_time >= tt.started_at
                      -- After its end only the trip's own late positions (server#374).
                      and (rp.fix_time <= tt.ended_at
                           or (rp.trip_instance_id = tt.trip_instance_id and rp.phase = 'on_trip'))
                      and rp.received_at > tt.built_at)
  loop
    -- One track that fails must not stop the deletes below (retention).
    begin
      perform private.archive_trip_track(v_trip.trip_instance_id);
    exception when others then
      raise warning 'trip track not rebuilt for trip instance %: %', v_trip.trip_instance_id, sqlerrm;
    end;
  end loop;

  delete from public.recent_position where fix_time < now() - interval '48 hours';

  delete from public.trip_track t
   using public.operator o
   where o.id = t.operator_id
     and t.ended_at < now() - make_interval(days => o.trip_track_retention_days);
end;
$$;
