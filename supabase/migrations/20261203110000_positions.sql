-- Positions without the Traccar server (server#41; internal concept
-- positions.md, decided 2026-11-30).
--
-- Phones send their positions directly to the engine (OsmAnd protocol,
-- `POST /v1/positions`). Traccar no longer keeps a position history for
-- Buspilot, so the engine keeps its own, small and short:
--
-- | What                 | Table                       | Kept                                  |
-- |----------------------|-----------------------------|---------------------------------------|
-- | Recent positions     | public.recent_position      | 48 hours (hourly job)                 |
-- | Trip track archive   | public.trip_track           | operator.shift_log_retention_days     |
--
-- Recent positions are written by the engine only for positions whose
-- coordinates it may keep (privacy windows: on a trip, and after it until its
-- window closes; 20261129200000_privacy_windows.sql). They serve engine
-- restarts and the trip track archive; nobody else reads them.
--
-- The trip track archive is the proof of the route driven: one row per trip
-- that ran (completed, or cancelled after it started), built by a trigger
-- when the trip ends, from the recent positions of its vehicle between its
-- start and end. A simplified line with the time per point (LineStringM,
-- M = Unix time in seconds), the stop times, the vehicle and the shift.
--
-- The 30-day `vehicle_position` table of data-model.md was never created;
-- nothing to drop.

-- -----------------------------------------------------------------------------
-- Recent positions (engine only, 48 hours)
-- -----------------------------------------------------------------------------

create table public.recent_position (
  operator_id uuid not null,
  vehicle_id uuid not null,
  -- The fix time from the phone or tracker (OsmAnd `timestamp`).
  fix_time timestamptz not null,
  -- The shift whose phone sent it; null for a vehicle's fixed device.
  shift_id uuid,
  -- The phone's or tracker's ID (shift.tracking_device_id or
  -- vehicle.traccar_device_id).
  device_id text not null check (length(device_id) between 1 and 128),
  -- on_trip: linked to the running trip; after_trip: the trip that ended.
  phase text not null check (phase in ('on_trip', 'after_trip')),
  trip_instance_id uuid,
  location extensions.geography(Point, 4326) not null,
  speed_kmh real check (speed_kmh >= 0),
  heading real check (heading >= 0 and heading < 360),
  accuracy_m real check (accuracy_m >= 0),
  received_at timestamptz not null default now(),
  -- One position per vehicle and fix time (the engine deduplicates by fix
  -- time; a retried write changes nothing).
  primary key (vehicle_id, fix_time),
  foreign key (operator_id, vehicle_id) references public.vehicle (operator_id, id) on delete cascade,
  foreign key (operator_id, shift_id) references public.shift (operator_id, id) on delete set null (shift_id),
  foreign key (operator_id, trip_instance_id) references public.trip_instance (operator_id, id) on delete set null (trip_instance_id)
);

create index recent_position_fix_time_idx on public.recent_position (fix_time);
-- For the ON DELETE SET NULL of the shift-log purge and trip deletions.
create index recent_position_shift_id_idx on public.recent_position (shift_id) where shift_id is not null;
create index recent_position_trip_instance_id_idx on public.recent_position (trip_instance_id) where trip_instance_id is not null;

comment on table public.recent_position is
  'Positions the engine kept (on a trip and after it, privacy windows), for 48 hours. Engine restarts and the trip track archive. Engine only (service role); no client access.';

-- Engine only: RLS on, no policies, no grants.
alter table public.recent_position enable row level security;
revoke all on public.recent_position from anon, authenticated;

-- -----------------------------------------------------------------------------
-- Trip track archive
-- -----------------------------------------------------------------------------

create table public.trip_track (
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null references public.operator (id) on delete cascade,
  -- null once the trip instance is deleted; the archive keeps the copies below.
  trip_instance_id uuid,
  kind public.trip_instance_kind not null,
  service_date date not null,
  route_id uuid,
  pattern_id uuid,
  -- Live trips: their title.
  title jsonb check (private.is_i18n_text(title)),
  status public.trip_instance_status not null check (status in ('completed', 'cancelled')),
  -- null after the vehicle was deleted (the archive stays, with vehicle_name).
  vehicle_id uuid,
  vehicle_name text not null,
  -- The shift whose phone sent most of the trip's positions, else the shift
  -- open on the vehicle when the trip ran (the person is only on the shift
  -- log); null without one, or after the shift log was purged.
  shift_id uuid,
  started_at timestamptz not null,
  ended_at timestamptz not null,
  -- Simplified line (about 8 m tolerance), M = Unix time (s) of each point.
  -- null when fewer than two positions were kept. A bus that only stood still
  -- keeps its first and last point.
  track extensions.geometry(LineStringM, 4326),
  -- Positions the line was built from (before simplification).
  position_count integer not null check (position_count >= 0),
  -- [{sequence, stop_id, state, arrived_at, departed_at, passed_at}], by sequence.
  stops jsonb not null default '[]'::jsonb check (jsonb_typeof(stops) = 'array'),
  created_at timestamptz not null default now(),
  -- When the line was last built: positions received later (a phone's
  -- offline queue) make the hourly job build it again (purge_positions).
  built_at timestamptz not null default now(),
  unique (trip_instance_id),
  check (ended_at >= started_at),
  foreign key (operator_id, trip_instance_id) references public.trip_instance (operator_id, id) on delete set null (trip_instance_id),
  foreign key (operator_id, vehicle_id) references public.vehicle (operator_id, id) on delete set null (vehicle_id),
  foreign key (operator_id, shift_id) references public.shift (operator_id, id) on delete set null (shift_id),
  foreign key (operator_id, route_id) references public.route (operator_id, id) on delete set null (route_id),
  foreign key (operator_id, pattern_id) references public.trip_pattern (operator_id, id) on delete set null (pattern_id)
);

create index trip_track_operator_date_idx on public.trip_track (operator_id, service_date);
create index trip_track_shift_id_idx on public.trip_track (shift_id) where shift_id is not null;
create index trip_track_vehicle_id_idx on public.trip_track (vehicle_id) where vehicle_id is not null;

comment on table public.trip_track is
  'One row per trip that ran: the simplified route driven with the time per point (LineStringM, M = Unix time in s), the stop times, vehicle and shift. Kept for operator.shift_log_retention_days.';

alter table public.trip_track enable row level security;
revoke all on public.trip_track from anon, authenticated;
grant select on public.trip_track to authenticated;

-- Owners and editors: every track of the operator.
create policy "editors read trip tracks" on public.trip_track
  for select to authenticated
  using (private.can_edit(operator_id));

-- Drivers: tracks of the shifts they were on. Riders: nothing.
create policy "crew read tracks of own shifts" on public.trip_track
  for select to authenticated
  using (shift_id is not null and private.is_shift_crew(shift_id) and private.is_staff(operator_id));

-- Douglas-Peucker tolerance in degrees of latitude (8 m). Along longitude it
-- is cos(latitude) of that (6.5 m in Kobe): between 5 and 10 m in Japan.
create function private.trip_track_tolerance()
returns double precision
language sql
immutable
set search_path = ''
as $$ select 8.0 / 111320.0 $$;

revoke execute on function private.trip_track_tolerance() from public, anon, authenticated;

-- Archives a trip that ran: from the recent positions of its vehicle between
-- its start and end. One row per trip; building it again replaces the line,
-- stop times and shift (positions that arrived late, from a phone's offline
-- queue). Called by the trigger below and the hourly job; also callable by
-- the service role, while the recent positions are still there.
create function private.archive_trip_track(p_trip_instance_id uuid)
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
begin
  select * into ti from public.trip_instance where id = p_trip_instance_id;
  if not found or ti.status not in ('completed', 'cancelled') or ti.started_at is null or ti.vehicle_id is null then
    return;
  end if;
  -- A rebuild keeps the window and vehicle of the first build (staff may
  -- change the trip later, or end it without ended_at: now() would keep
  -- growing the window).
  select tt.vehicle_id, tt.started_at, tt.ended_at into v_vehicle, v_started, v_ended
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

  select coalesce(jsonb_agg(jsonb_build_object(
           'sequence', se.stop_sequence,
           'stop_id', coalesce(tis.stop_id, ps.stop_id),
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
   where se.trip_instance_id = ti.id;

  insert into public.trip_track
    (operator_id, trip_instance_id, kind, service_date, route_id, pattern_id, title, status,
     vehicle_id, vehicle_name, shift_id, started_at, ended_at, track, position_count, stops)
  values
    (ti.operator_id, ti.id, ti.kind, ti.service_date, ti.route_id, ti.pattern_id, ti.title, ti.status,
     v_vehicle, coalesce(v_name, ''), v_shift, v_started, v_ended, v_line, v_count, v_stops)
  -- Only what positions and stop events change; the trip's copies, vehicle
  -- and window stay as first built.
  on conflict (trip_instance_id) do update set
    status = excluded.status,
    shift_id = excluded.shift_id,
    track = excluded.track,
    position_count = excluded.position_count,
    stops = excluded.stops,
    built_at = now();
end;
$$;

revoke execute on function private.archive_trip_track(uuid) from public, anon, authenticated;

create function private.trip_instance_archive_track()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Archiving must never block ending a trip (the engine's position, a
  -- staff action): on an error the trip ends without a track, with a warning.
  begin
    perform private.archive_trip_track(new.id);
  exception when others then
    raise warning 'trip track not archived for trip instance %: %', new.id, sqlerrm;
  end;
  return null;
end;
$$;

revoke execute on function private.trip_instance_archive_track() from public, anon, authenticated;

-- When a trip that ran ends: completed by the engine (last stop, window
-- closed) or by staff, or cancelled after it started. The engine writes the
-- trip row last in its transaction, so the completing position and stop
-- events are already there.
create trigger archive_track
  after update of status on public.trip_instance
  for each row
  when (old.status = 'active' and new.status in ('completed', 'cancelled'))
  execute function private.trip_instance_archive_track();

-- -----------------------------------------------------------------------------
-- Retention
-- -----------------------------------------------------------------------------

-- Rebuilds tracks that got late positions; then deletes recent positions
-- after 48 hours and trip tracks with the shift log
-- (operator.shift_log_retention_days, counted from the trip's end). Hourly,
-- so a position is gone at most 49 hours after its fix. Separate from the
-- daily purge_expired_data job.
create function private.purge_positions()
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
                      and rp.fix_time between tt.started_at and tt.ended_at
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
     and t.ended_at < now() - make_interval(days => o.shift_log_retention_days);
end;
$$;

revoke execute on function private.purge_positions() from public, anon, authenticated;

select cron.schedule('buspilot-purge-positions', '23 * * * *', 'select private.purge_positions()');

comment on column public.operator.shift_log_retention_days is
  'Days the shift log (shifts, crew, planned shifts, checklist records except the alcohol check) is kept after a shift ends, and the trip track archive after a trip ends.';

-- -----------------------------------------------------------------------------
-- vehicle.traccar_device_id
-- -----------------------------------------------------------------------------

-- Kept under its name for now (Office reads and writes it; a rename needs an
-- Office change in the same deploy). Its meaning is no longer tied to the
-- Traccar server.
comment on column public.vehicle.traccar_device_id is
  'Fixed device ID of the vehicle: a dedicated phone or an installed tracker (the OsmAnd `id` it sends to the engine, or its uniqueId behind a Traccar adapter). Only used when sign_in_required is false; phones of drivers who sign in are bound per shift (shift.tracking_device_id). To be renamed tracker_device_id.';
