-- The line of a route pattern, recorded from one drive (server#488).
--
-- The engine leaves out timetabled trips on a pattern without a line (shape),
-- and nothing made one for an operator's own routes. Staff drive the route
-- once, and a person checks the line before it is used:
--
-- 1. start_route_recording() makes a live trip whose planned stops are the
--    pattern's stops (save_live_trip), and a route_recording row that ties
--    the trip to the pattern. Riders don't see the trip: no route, no
--    audience. The engine follows it by its stops, as any live trip without
--    a line, and its track goes to trip_track.
-- 2. When the trip has ended, route_recording_line() works out the proposed
--    line from that track and the pattern's stops, each time it is asked.
--    Nothing is stored, so a track built again with late positions or a stop
--    that moved needs no upkeep.
-- 3. accept_route_recording() makes the shape and sets it on the pattern and
--    on the route's other patterns with the same stops that have no line.
--    discard_route_recording() leaves it unused.
--
-- route_recording is from the first migration; nothing has written to it.
-- Its columns that copied the drive (track, stops, times, vehicle) go: the
-- trip and its track have them.
--
-- Deploy order: an engine from before this migration follows the drive too,
-- with fewer positions. An engine that knows it reads route_recording: until
-- the migration is applied, its loads of trips fail and are tried again.

-- -----------------------------------------------------------------------------
-- Table
-- -----------------------------------------------------------------------------

drop policy "staff record routes" on public.route_recording;
drop policy "staff update route recordings" on public.route_recording;
drop policy "editors delete route recordings" on public.route_recording;

-- Rows of the old form have no trip; no client has made any.
delete from public.route_recording;

alter table public.route_recording
  drop column vehicle_id,
  drop column started_at,
  drop column ended_at,
  -- Their checks go with them.
  drop column track,
  drop column suggested_stops,
  drop constraint route_recording_operator_id_pattern_id_fkey,
  add constraint route_recording_operator_id_pattern_id_fkey
    foreign key (operator_id, pattern_id) references public.trip_pattern (operator_id, id) on delete cascade,
  alter column pattern_id set not null,
  alter column created_by set default auth.uid(),
  add column trip_instance_id uuid not null unique,
  add column shape_id uuid,
  add column decided_by uuid references auth.users (id) on delete set null,
  add column decided_at timestamptz,
  add foreign key (operator_id, trip_instance_id) references public.trip_instance (operator_id, id) on delete cascade,
  add foreign key (operator_id, shape_id) references public.shape (operator_id, id) on delete set null (shape_id);

create index route_recording_pattern_id_idx on public.route_recording (operator_id, pattern_id);
create index route_recording_shape_id_idx on public.route_recording (shape_id) where shape_id is not null;

comment on table public.route_recording is
  'A drive that records the line of a pattern (server#488). status: recording (the trip is planned or runs), review (it has ended; somebody decides), converted (its line is in use: shape_id), discarded.';

-- Written by the functions below only: a recording belongs to a drive that
-- was made for it, never to a trip with riders or one that is over.
revoke insert, update, delete, truncate on public.route_recording from anon, authenticated;

-- -----------------------------------------------------------------------------
-- 1. Start
-- -----------------------------------------------------------------------------

-- Ties a new live trip to the pattern; for start_route_recording, which runs
-- with the caller's rights. Not in the API's schema.
create function private.add_route_recording(p_pattern_id uuid, p_trip_instance_id uuid)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if private.trip_instance_access(p_trip_instance_id) is distinct from 3 then
    raise exception 'trip not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  insert into public.route_recording (operator_id, pattern_id, trip_instance_id)
  select ti.operator_id, p_pattern_id, ti.id
    from public.trip_instance ti
   where ti.id = p_trip_instance_id and ti.kind = 'live' and ti.status = 'planned' and ti.pattern_id is null
  returning id into strict v_id;
  return v_id;
end;
$$;

-- Caller's rights: save_live_trip and the policies decide (editors; drivers
-- for their vehicles). Asked again for the same pattern and vehicle while the
-- drive runs, or is planned for that day, it answers with that one (a later
-- day is a new drive, also while one runs); a planned
-- one gets the pattern's stops as they are now.
--
-- Errors: P0002 pattern not found; 22023 no vehicle, fewer than two stops;
-- 55000 pattern archived; 42501 not allowed; 54000 more stops than a live
-- trip can have.
create function public.start_route_recording(
  p_pattern_id uuid,
  p_vehicle_id uuid,
  p_service_date date default null
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_pattern record;
  v_date date;
  v_stops jsonb;
  v_drive record;
  v_trip uuid;
begin
  if (select auth.uid()) is null then
    raise exception 'not signed in' using errcode = 'insufficient_privilege';
  end if;
  -- The engine follows a live trip only with its vehicle.
  if p_vehicle_id is null then
    raise exception 'a recording needs a vehicle' using errcode = 'invalid_parameter_value';
  end if;
  select p.operator_id, p.archived_at, (now() at time zone o.timezone)::date as today
    into v_pattern
    from public.trip_pattern p
    join public.operator o on o.id = p.operator_id
   where p.id = p_pattern_id;
  if not found then
    raise exception 'pattern not found' using errcode = 'no_data_found';
  end if;
  if v_pattern.archived_at is not null then
    raise exception 'pattern archived' using errcode = 'object_not_in_prerequisite_state',
      hint = 'Use the pattern again first.';
  end if;
  if (select count(*) from public.pattern_stop ps where ps.pattern_id = p_pattern_id) < 2 then
    raise exception 'the pattern needs at least two stops' using errcode = 'invalid_parameter_value';
  end if;
  v_date := coalesce(p_service_date, v_pattern.today);

  select jsonb_agg(jsonb_build_object('stop_sequence', ps.stop_sequence, 'stop_id', ps.stop_id) order by ps.stop_sequence)
    into v_stops
    from public.pattern_stop ps where ps.pattern_id = p_pattern_id;

  -- A second tap, or the same request sent again. A drive that runs past
  -- midnight is still the same one.
  perform pg_advisory_xact_lock(hashtextextended('route_recording:' || p_pattern_id || ':' || p_vehicle_id, 0));
  select rr.id, ti.id as trip_id, ti.status, ti.title, ti.route_id, ti.visible_until into v_drive
    from public.route_recording rr
    join public.staff_trip_instance ti on ti.id = rr.trip_instance_id
   where rr.pattern_id = p_pattern_id and rr.status = 'recording'
     and ti.vehicle_id = p_vehicle_id
     and case ti.status when 'active' then v_date <= v_pattern.today when 'planned' then ti.service_date = v_date end
   order by ti.status = 'active' desc, rr.created_at
   limit 1;
  if found then
    if v_drive.status = 'planned' and v_stops is distinct from (
      select jsonb_agg(jsonb_build_object('stop_sequence', tis.stop_sequence, 'stop_id', tis.stop_id) order by tis.stop_sequence)
        from public.trip_instance_stop tis where tis.trip_instance_id = v_drive.trip_id
    ) then
      -- The pattern was edited since the drive was planned.
      perform public.save_live_trip(
        p_trip_id => v_drive.trip_id,
        p_title => v_drive.title,
        p_vehicle_id => p_vehicle_id,
        p_route_id => v_drive.route_id,
        p_visible_until => v_drive.visible_until,
        p_stops => v_stops
      );
    end if;
    return jsonb_build_object('id', v_drive.id, 'trip_instance_id', v_drive.trip_id, 'status', 'already_started');
  end if;

  v_trip := (public.save_live_trip(
    p_operator_id => v_pattern.operator_id,
    -- Staff only; the apps show the route's name with it.
    p_title => jsonb_build_object('ja', '経路の記録', 'en', 'Route recording'),
    p_vehicle_id => p_vehicle_id,
    p_service_date => v_date,
    p_stops => v_stops
  ) ->> 'id')::uuid;
  return jsonb_build_object(
    'id', private.add_route_recording(p_pattern_id, v_trip), 'trip_instance_id', v_trip, 'status', 'started');
end;
$$;

comment on function public.start_route_recording(uuid, uuid, date) is
  'Starts a drive that records a pattern''s line (server#488): a live trip with the pattern''s stops, for staff only. Returns id, trip_instance_id and status (started | already_started).';

-- The drive is over: to be looked at, or, if it never started, nothing to look at.
create function private.route_recording_trip_ended()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.route_recording
     set status = case when new.started_at is null then 'discarded' else 'review' end::public.route_recording_status
   where trip_instance_id = new.id and status = 'recording';
  return null;
end;
$$;

create trigger route_recording_trip_ended
  after update of status on public.trip_instance
  for each row
  when (new.kind = 'live' and old.status in ('planned', 'active') and new.status in ('completed', 'cancelled'))
  execute function private.route_recording_trip_ended();

-- -----------------------------------------------------------------------------
-- 2. The proposed line
-- -----------------------------------------------------------------------------

-- The recorded drive as a line along the pattern's stops, as both are now.
--
-- line     from the first stop to the last (the whole track while one of the
--          two is missing); null without a usable track
-- stops    per pattern stop, in order: sequence, stop_id, dist_m (metres
--          along the line; null: the bus did not come within 100 m of it, in
--          the order of the stops), off_m (metres from the stop to the line)
-- problem  no_track: fewer than two positions, or the bus never moved from
--          the first stop to the last; stops_missed; null: fit for use
create function private.route_recording_match(
  p_recording_id uuid,
  out line extensions.geography,
  out stops jsonb,
  out problem text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  -- A position nearer than this to the one before adds only GPS noise (m).
  c_spacing constant double precision := 10;
  -- Faster than any bus between two positions: an outlier (m/s, 130 km/h).
  c_max_speed constant double precision := 36;
  -- A stop belongs to the line within this distance (m).
  c_stop_radius constant double precision := 100;
  -- Costs next to the distance (m): a pass at another time than the engine
  -- saw the bus at the stop (all of it from a minute on, less below), and a
  -- stop left out (more than any pass).
  c_other_time constant double precision := 50;
  c_missed constant double precision := 200;
  c_inf constant double precision := 'infinity';
  v_track extensions.geometry;
  v_events jsonb;
  v_pattern uuid;
  v_srid integer;
  v_points extensions.geometry[] := '{}';
  v_last extensions.geometry;
  v_last_at double precision;
  v_planar extensions.geometry;
  v_length double precision;
  r record;
  -- The pattern's stops, by position in the pattern.
  s_seq integer[];
  s_stop uuid[];
  s_dist double precision[];
  s_off double precision[];
  -- Places on the line that are near a stop, by distance along the line.
  c_stop integer[];
  c_m double precision[];
  c_off double precision[];
  c_cost double precision[];
  c_best double precision[];
  c_back integer[];
  v_n integer;
  v_none double precision := 0;
  v_run double precision;
  v_run_at integer;
  v_from double precision;
  v_to double precision;
  v_scale double precision;
begin
  select rr.pattern_id, tt.track, tt.stops into v_pattern, v_track, v_events
    from public.route_recording rr
    left join public.trip_track tt on tt.trip_instance_id = rr.trip_instance_id
   where rr.id = p_recording_id;
  select array_agg(ps.stop_sequence order by ps.stop_sequence), array_agg(ps.stop_id order by ps.stop_sequence)
    into s_seq, s_stop
    from public.pattern_stop ps where ps.pattern_id = v_pattern;
  s_dist := array_fill(null::double precision, array[coalesce(cardinality(s_seq), 0)]);
  s_off := s_dist;

  if v_track is not null then
    -- Metres: the projection PostGIS itself uses for this area.
    v_srid := extensions._st_bestsrid(extensions.st_force2d(v_track)::extensions.geography);
    for r in
      select d.geom, extensions.st_m(d.geom) as at
        from extensions.st_dumppoints(extensions.st_transform(v_track, v_srid)) d
       order by d.path
    loop
      if v_last is not null and (
        extensions.st_distance(r.geom, v_last) < c_spacing
        or extensions.st_distance(r.geom, v_last) > c_max_speed * greatest(r.at - v_last_at, 1)
      ) then
        continue;
      end if;
      v_points := v_points || r.geom;
      v_last := r.geom;
      v_last_at := r.at;
    end loop;
  end if;
  if cardinality(v_points) < 2 or coalesce(cardinality(s_seq), 0) < 2 then
    problem := 'no_track';
  else
    v_planar := extensions.st_force2d(extensions.st_makeline(v_points));
    v_length := extensions.st_length(v_planar);

    -- Per stop and stretch between two positions: the nearest place, if near.
    with stop as (
      select u.k::integer as k,
             extensions.st_transform(s.location::extensions.geometry, v_srid) as geom,
             -- When it arrived: the engine notes a departure only well after it.
             extract(epoch from coalesce(e.arrived_at, e.passed_at, e.departed_at)) as seen_at
        from unnest(s_seq, s_stop) with ordinality as u (seq, stop_id, k)
        join public.stop s on s.id = u.stop_id
        left join jsonb_to_recordset(v_events)
          as e (sequence integer, stop_id uuid, arrived_at timestamptz, departed_at timestamptz, passed_at timestamptz)
          on e.sequence = u.seq and e.stop_id = u.stop_id
    ), point as (
      select u.i, u.geom, extensions.st_m(u.geom) as at, lead(u.geom) over w as next_geom, lead(extensions.st_m(u.geom)) over w as next_at
        from unnest(v_points) with ordinality as u (geom, i)
      window w as (order by u.i)
    ), stretch as (
      select p.*, extensions.st_force2d(extensions.st_makeline(p.geom, p.next_geom)) as seg,
             extensions.st_distance(p.geom, p.next_geom) as len,
             coalesce(sum(extensions.st_distance(p.geom, p.next_geom)) over (order by p.i rows between unbounded preceding and 1 preceding), 0) as start_m
        from point p where p.next_geom is not null
    ), place as (
      select stop.k, x.start_m + f.share * x.len as m, extensions.st_distance(stop.geom, x.seg) as off,
             -- Seconds between the time the bus was on this stretch and at the
             -- stop. Not the time at the place itself: the track has no point
             -- for a bus that waited on the way, only the stretch is sure.
             greatest(stop.seen_at - x.next_at, x.at - stop.seen_at, 0) as apart
        from stop
        join stretch x on extensions.st_dwithin(stop.geom, x.seg, c_stop_radius)
       cross join lateral (select extensions.st_linelocatepoint(x.seg, stop.geom) as share) f
    )
    select array_agg(p.k order by p.m, p.k), array_agg(p.m order by p.m, p.k), array_agg(p.off order by p.m, p.k),
           array_agg(p.off + c_other_time * least(coalesce(p.apart, 0) / 60, 1) order by p.m, p.k)
      into c_stop, c_m, c_off, c_cost
      from place p;
    v_n := coalesce(cardinality(c_m), 0);

    -- One place per stop, never behind the stop before, at the lowest total
    -- cost. After stop k, c_best[i] is the cost up to k with the bus last
    -- seen at place i, and v_none the cost with no stop placed at all.
    c_best := array_fill(c_inf, array[v_n]);
    c_back := array_fill(0, array[v_n]);
    for k in 1 .. cardinality(s_seq) loop
      v_run := v_none;
      v_run_at := 0;
      for i in 1 .. v_n loop
        if c_stop[i] = k then
          c_best[i] := v_run + c_cost[i];
          c_back[i] := v_run_at;
        elsif c_best[i] < c_inf then
          if c_best[i] < v_run then
            v_run := c_best[i];
            v_run_at := i;
          end if;
          c_best[i] := c_best[i] + c_missed;
        end if;
      end loop;
      v_none := v_none + c_missed;
    end loop;
    v_run := v_none;
    v_run_at := 0;
    for i in 1 .. v_n loop
      if c_best[i] < v_run then
        v_run := c_best[i];
        v_run_at := i;
      end if;
    end loop;
    while v_run_at > 0 loop
      s_dist[c_stop[v_run_at]] := c_m[v_run_at];
      s_off[c_stop[v_run_at]] := c_off[v_run_at];
      v_run_at := c_back[v_run_at];
    end loop;

    -- From the first stop to the last; the way from and to the depot goes.
    v_from := coalesce(s_dist[1], 0);
    v_to := coalesce(s_dist[cardinality(s_dist)], v_length);
    if array_position(s_dist, null) is not null then
      problem := 'stops_missed';
    end if;
    if v_to - v_from < c_spacing then
      problem := 'no_track';
      s_dist := array_fill(null::double precision, array[cardinality(s_seq)]);
      s_off := s_dist;
    else
      line := extensions.st_transform(
        extensions.st_linesubstring(v_planar, v_from / v_length, least(v_to / v_length, 1)), 4326)::extensions.geography;
      -- Metres on the ground, as the engine measures shapes.
      v_scale := extensions.st_length(line) / (v_to - v_from);
    end if;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'sequence', s_seq[k], 'stop_id', s_stop[k],
           'dist_m', round(((s_dist[k] - v_from) * v_scale)::numeric, 1),
           'off_m', round(s_off[k]::numeric)) order by k), '[]'::jsonb)
    into stops
    from generate_subscripts(s_seq, 1) k;
end;
$$;

-- The patterns that get the line of a recording of p_pattern_id: itself, and
-- the route's other patterns in use with the same stops in the same order
-- that have no line, or the one that is replaced.
create function private.route_recording_patterns(p_pattern_id uuid)
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select o.id
    from public.trip_pattern p
    join public.trip_pattern o on o.operator_id = p.operator_id and o.route_id = p.route_id
   where p.id = p_pattern_id
     and (o.id = p.id
          or (o.archived_at is null
              and (o.shape_id is null or o.shape_id = p.shape_id)
              and (select array_agg(ps.stop_id order by ps.stop_sequence) from public.pattern_stop ps where ps.pattern_id = o.id)
                = (select array_agg(ps.stop_id order by ps.stop_sequence) from public.pattern_stop ps where ps.pattern_id = p.id)))
$$;

-- What the person looks at. version stands for exactly this line and these
-- places of the stops.
create function private.route_recording_version(p_line extensions.geography, p_stops jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select md5(coalesce(encode(extensions.st_asbinary(p_line), 'hex'), '') || p_stops::text)
$$;

-- Owners and editors. Errors: 42501 not found or not allowed; 55000 the drive
-- has not ended, or somebody has decided already.
create function public.route_recording_line(p_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_rr public.route_recording;
  m record;
begin
  select * into v_rr from public.route_recording rr where rr.id = p_id;
  if v_rr.id is null or not private.can_edit(v_rr.operator_id) then
    raise exception 'recording not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if v_rr.status <> 'review' then
    raise exception 'the recording is not waiting for a decision (%)', v_rr.status using errcode = 'object_not_in_prerequisite_state';
  end if;
  select * into m from private.route_recording_match(p_id);
  return jsonb_build_object(
    'id', v_rr.id,
    'pattern_id', v_rr.pattern_id,
    'trip_instance_id', v_rr.trip_instance_id,
    'line', extensions.st_asgeojson(m.line)::jsonb,
    'length_m', round(extensions.st_length(m.line)::numeric),
    'stops', m.stops,
    'problem', m.problem,
    'pattern_ids', (select jsonb_agg(p order by p) from private.route_recording_patterns(v_rr.pattern_id) p),
    'version', private.route_recording_version(m.line, m.stops)
  );
end;
$$;

comment on function public.route_recording_line(uuid) is
  'The line a recorded drive would give its pattern (server#488), worked out now: line (GeoJSON), length_m, stops (sequence, stop_id, dist_m, off_m), problem (no_track | stops_missed | null), pattern_ids that would get it, version for accept_route_recording.';

-- -----------------------------------------------------------------------------
-- 3. A person decides
-- -----------------------------------------------------------------------------

-- Owners and editors. Errors: 42501 not found or not allowed; 55000 not
-- waiting for a decision, or the pattern is archived; 40001 the line is not
-- the one looked at any more (late positions, a changed stop): look again;
-- 23514 no usable line (problem); 55006 a trip of a pattern that would get
-- the line runs.
create function public.accept_route_recording(p_id uuid, p_version text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_rr public.route_recording;
  v_patterns uuid[];
  v_old uuid;
  v_shape uuid;
  m record;
begin
  select * into v_rr from public.route_recording rr where rr.id = p_id for update;
  if v_rr.id is null or not private.can_edit(v_rr.operator_id) then
    raise exception 'recording not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if v_rr.status <> 'review' then
    raise exception 'the recording is not waiting for a decision (%)', v_rr.status using errcode = 'object_not_in_prerequisite_state';
  end if;
  -- The route's patterns, so that nobody saves their stops meanwhile
  -- (save_pattern_stops locks the pattern first).
  perform 1
    from public.trip_pattern p
   where p.route_id = (select x.route_id from public.trip_pattern x where x.id = v_rr.pattern_id)
   order by p.id
     for update;
  select p.shape_id into v_old from public.trip_pattern p where p.id = v_rr.pattern_id and p.archived_at is null;
  if not found then
    raise exception 'pattern archived' using errcode = 'object_not_in_prerequisite_state', hint = 'Use the pattern again first.';
  end if;

  select * into m from private.route_recording_match(p_id);
  if p_version is distinct from private.route_recording_version(m.line, m.stops) then
    raise exception 'the line changed since it was looked at' using errcode = 'serialization_failure', hint = 'Load it again.';
  end if;
  if m.problem is not null then
    raise exception 'the recording gives no usable line (%)', m.problem using errcode = 'check_violation',
      hint = 'Drive the route again.';
  end if;
  v_patterns := array(select private.route_recording_patterns(v_rr.pattern_id));
  -- Its progress is measured along the line it started with.
  if exists (select 1 from public.trip_instance ti where ti.pattern_id = any (v_patterns) and ti.status = 'active') then
    raise exception 'a trip of this pattern is running' using errcode = 'object_in_use', hint = 'Wait until it has ended.';
  end if;

  insert into public.shape (operator_id, geom, source)
  values (v_rr.operator_id, m.line, 'recording')
  returning id into v_shape;
  update public.trip_pattern set shape_id = v_shape where id = any (v_patterns);
  update public.pattern_stop ps
     set dist_along_shape = d.dist
    from (select p.pattern_id, p.stop_sequence, (s.e ->> 'dist_m')::double precision as dist
            from (select x.pattern_id, x.stop_sequence, row_number() over (partition by x.pattern_id order by x.stop_sequence) as n
                    from public.pattern_stop x where x.pattern_id = any (v_patterns)) p
            join jsonb_array_elements(m.stops) with ordinality as s (e, n) on s.n = p.n) d
   where ps.pattern_id = d.pattern_id and ps.stop_sequence = d.stop_sequence;
  -- A recorded line nobody uses any more.
  delete from public.shape s
   where s.id = v_old and s.source = 'recording'
     and not exists (select 1 from public.trip_pattern p where p.shape_id = s.id);
  update public.route_recording
     set status = 'converted', shape_id = v_shape, decided_by = (select auth.uid()), decided_at = now()
   where id = p_id;
  return jsonb_build_object('shape_id', v_shape, 'pattern_ids', to_jsonb(v_patterns));
end;
$$;

comment on function public.accept_route_recording(uuid, text) is
  'Uses the line of a recorded drive (server#488) for its pattern and the route''s patterns with the same stops and no line. p_version: from route_recording_line, the line the person looked at. Returns shape_id and pattern_ids.';

-- Owners and editors. A drive that has not ended is ended with end_trip_early.
create function public.discard_route_recording(p_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_rr public.route_recording;
begin
  select * into v_rr from public.route_recording rr where rr.id = p_id for update;
  if v_rr.id is null or not private.can_edit(v_rr.operator_id) then
    raise exception 'recording not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if v_rr.status = 'discarded' then
    return;
  end if;
  if v_rr.status <> 'review' then
    raise exception 'the recording is not waiting for a decision (%)', v_rr.status using errcode = 'object_not_in_prerequisite_state';
  end if;
  update public.route_recording
     set status = 'discarded', decided_by = (select auth.uid()), decided_at = now()
   where id = p_id;
end;
$$;

comment on function public.discard_route_recording(uuid) is
  'Leaves a recorded drive unused (server#488); the pattern stays as it is.';

-- -----------------------------------------------------------------------------
-- Grants
-- -----------------------------------------------------------------------------

revoke execute on function private.add_route_recording(uuid, uuid) from public, anon;
grant execute on function private.add_route_recording(uuid, uuid) to authenticated;

revoke execute on function
  private.route_recording_trip_ended(),
  private.route_recording_match(uuid),
  private.route_recording_patterns(uuid),
  private.route_recording_version(extensions.geography, jsonb)
  from public, anon, authenticated;

revoke execute on function
  public.start_route_recording(uuid, uuid, date),
  public.route_recording_line(uuid),
  public.accept_route_recording(uuid, text),
  public.discard_route_recording(uuid)
  from public, anon;
grant execute on function
  public.start_route_recording(uuid, uuid, date),
  public.route_recording_line(uuid),
  public.accept_route_recording(uuid, text),
  public.discard_route_recording(uuid)
  to authenticated;
