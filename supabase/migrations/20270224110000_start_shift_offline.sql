-- Starting a shift without signal (vehicle-app#186, item 7).
--
-- The driver starts at once; Crew queues the start on the phone and sends it
-- when signal returns, as it does with the end (20270206100000):
-- - start_shift takes an ID made on the phone (p_client_id), which becomes
--   the shift's ID: sent twice, there is one shift, and the queued checks and
--   the end can name it before the start was answered;
-- - and the time the driver started (p_started_at), kept between seven days
--   ago and now. Such a start asks nothing and stops nobody: the bus is
--   already on the road.
--
-- If another driver had the bus meanwhile, both shifts stay. So a vehicle can
-- have more than one open shift, all but one started without signal. Riders
-- see no live data of the bus while two phones track for it (the engine);
-- the office gets a note (shift_overlap_note) and nobody else hears of it.

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------

alter table public.shift add column started_offline boolean not null default false;

comment on column public.shift.started_offline is
  'Started on the phone without signal and sent later: started_at is the driver''s time, created_at when it arrived.';

-- One open shift per vehicle, not counting those started without signal.
drop index public.shift_open_vehicle_uniq;
create unique index shift_open_vehicle_uniq on public.shift (vehicle_id) where ended_at is null and not started_offline;
create index shift_open_vehicle_idx on public.shift (vehicle_id) where ended_at is null;

-- Two shifts that had the same bus at the same time, found when a start sent
-- later arrived. Not a fault of anybody: the phones could not know.
create table public.shift_overlap (
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null,
  -- The shift started without signal, and the other one.
  shift_id uuid not null,
  other_shift_id uuid not null,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid references auth.users (id) on delete set null,
  unique (shift_id, other_shift_id),
  check (shift_id <> other_shift_id),
  foreign key (operator_id, shift_id) references public.shift (operator_id, id) on delete cascade,
  foreign key (operator_id, other_shift_id) references public.shift (operator_id, id) on delete cascade
);

create index shift_overlap_operator_idx on public.shift_overlap (operator_id, created_at desc);
create index shift_overlap_other_idx on public.shift_overlap (operator_id, other_shift_id);

comment on table public.shift_overlap is
  'Two shifts on the same bus at the same time, one of them started without signal (vehicle-app#186). Office reads shift_overlap_note.';

alter table public.shift_overlap enable row level security;

create policy "editors read shift overlaps" on public.shift_overlap
  for select to authenticated
  using (private.can_edit(operator_id));

revoke all on public.shift_overlap from anon, authenticated;
grant select on public.shift_overlap to authenticated;
grant all on public.shift_overlap to service_role;

create trigger z_support_change after insert or update or delete on public.shift_overlap
  for each row execute function private.log_support_change('id');

-- The notes for the office: pairs nobody has sorted out yet that still
-- overlap by more than five minutes. The times are read now, so a note goes
-- by itself when the driver's own end arrives and the shifts no longer
-- overlap. An earlier shift that ended by itself is no news either: its
-- driver had stopped and only the end was missing.
create view public.shift_overlap_note with (security_invoker = true) as
  select o.id, o.operator_id, o.created_at,
         s.vehicle_id, s.vehicle_name,
         s.id as shift_id, s.started_by as driver_user_id, s.started_at, s.ended_at,
         x.id as other_shift_id, x.started_by as other_driver_user_id, x.started_at as other_started_at, x.ended_at as other_ended_at,
         greatest(s.started_at, x.started_at) as overlap_from,
         least(s.ended_at, x.ended_at) as overlap_to
    from public.shift_overlap o
    join public.shift s on s.id = o.shift_id
    join public.shift x on x.id = o.other_shift_id
   where o.resolved_at is null
     and least(coalesce(s.ended_at, now()), coalesce(x.ended_at, now())) - greatest(s.started_at, x.started_at) > interval '5 minutes'
     and case when s.started_at <= x.started_at then s.ended_how else x.ended_how end is distinct from 'automatic';

comment on view public.shift_overlap_note is
  'For Office: two drivers had the same bus at the same time (one started without signal). overlap_to is null while both shifts are open. resolve_shift_overlap(id) puts a note away.';

revoke all on public.shift_overlap_note from anon, authenticated;
grant select on public.shift_overlap_note to authenticated, service_role;

-- Puts a note away ("sorted out"). Owners and editors. Changes no shift.
create function public.resolve_shift_overlap(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_operator uuid;
begin
  select o.operator_id into v_operator from public.shift_overlap o where o.id = p_id;
  if v_operator is null or not private.can_edit(v_operator) then
    raise exception 'not allowed to change this note' using errcode = 'insufficient_privilege';
  end if;
  update public.shift_overlap set resolved_at = now(), resolved_by = (select auth.uid())
   where id = p_id and resolved_at is null;
  return jsonb_build_object('status', 'resolved');
end;
$$;

revoke execute on function public.resolve_shift_overlap(uuid) from public, anon;
grant execute on function public.resolve_shift_overlap(uuid) to authenticated;

-- As in 20261130100000_shifts.sql, with started_offline.
create or replace function private.shift_json(p_shift_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', s.id,
    'operator_id', s.operator_id,
    'vehicle_id', s.vehicle_id,
    'vehicle_name', s.vehicle_name,
    'planned_shift_id', s.planned_shift_id,
    'tracking_device_id', s.tracking_device_id,
    'tracking', s.tracking_device_id is not null and s.ended_at is null,
    'started_at', s.started_at,
    'started_by', s.started_by,
    'ended_at', s.ended_at,
    'ended_how', s.ended_how,
    'takeover_of', s.takeover_of,
    'started_offline', s.started_offline
  )
  from public.shift s
  where s.id = p_shift_id
$$;

-- -----------------------------------------------------------------------------
-- Which shift-start record counts: at a time in the past too
-- -----------------------------------------------------------------------------

-- As in 20261207100000_wrong_bus.sql. p_at: when the shift started; records
-- made after it do not count for a start in the past.
drop function private.shift_start_record(uuid, uuid, uuid);

create function private.shift_start_record(p_checklist_id uuid, p_vehicle_id uuid, p_user_id uuid, p_at timestamptz default now())
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select r.id
    from public.checklist_record r
    join public.checklist c on c.id = r.checklist_id
    left join public.shift s on s.id = r.shift_id
   where r.checklist_id = p_checklist_id
     and r.user_id = p_user_id
     and r.moment = 'shift_start'
     and r.checked_at > p_at - private.shift_start_check_max_age()
     and (p_at >= now() or r.checked_at <= p_at)
     and not r.blocking_failed
     and (
       (r.vehicle_id = p_vehicle_id and r.shift_id is null)
       or (c.template = 'alcohol_check'
           and (r.shift_id is null or (s.ended_at is not null and s.ended_by = p_user_id and s.ended_how = 'by_hand')))
     )
     and not exists (
       select 1 from public.checklist_record f
        where f.operator_id = r.operator_id
          and f.user_id = p_user_id
          and f.moment = 'shift_start'
          and f.blocking_failed
          and f.checked_at > r.checked_at
          and (p_at >= now() or f.checked_at <= p_at)
     )
   order by (r.shift_id is null) desc, r.checked_at desc, r.created_at desc
   limit 1
$$;

revoke execute on function private.shift_start_record(uuid, uuid, uuid, timestamptz) from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- start_shift
-- -----------------------------------------------------------------------------

-- The caller's shift already made with this ID; null if there is none (or no
-- ID). Another person's: refused without a word about it (IDs are random).
-- Volatile: a call that waited for the vehicle's lock must see the shift the
-- other one committed.
create function private.shift_sent_before(p_client_id uuid, p_uid uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_by uuid;
begin
  if p_client_id is null then
    return null;
  end if;
  select s.started_by into v_by from public.shift s where s.id = p_client_id;
  if not found then
    return null;
  end if;
  if v_by is distinct from p_uid then
    raise exception 'shift ID already used' using errcode = 'unique_violation';
  end if;
  return jsonb_build_object('status', 'already_started', 'shift', private.shift_json(p_client_id));
end;
$$;

revoke execute on function private.shift_sent_before(uuid, uuid) from public, anon, authenticated;

-- A start the driver made without signal, sent later. Called by start_shift
-- after its checks (signed in, may drive the vehicle, ID not used yet), with
-- the vehicle locked. The driver has been driving, so nothing is asked and
-- nobody is stopped: other shifts on the vehicle stay as they are.
create function private.start_shift_late(
  p_vehicle_id uuid, p_device_id text, p_planned_shift_id uuid, p_client_id uuid, p_started_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_vehicle public.vehicle;
  v_device text;
  v_device_operator uuid;
  v_start timestamptz := least(now(), greatest(p_started_at, now() - interval '7 days'));
  v_end timestamptz;
  v_before uuid;
  v_check record;
  v_record uuid;
  v_records uuid[] := '{}';
  v_missing uuid[] := '{}';
begin
  select * into v_vehicle from public.vehicle v where v.id = p_vehicle_id;

  v_device := case when v_vehicle.sign_in_required then nullif(btrim(p_device_id), '') end;
  if v_device is not null then
    if not private.is_tracking_device_id(v_device) then
      raise exception 'invalid device ID' using errcode = 'invalid_parameter_value';
    end if;
    insert into public.tracking_device (device_id, operator_id)
    values (v_device, v_vehicle.operator_id)
    on conflict (device_id) do update set last_used_at = now()
      where public.tracking_device.operator_id = excluded.operator_id
    returning operator_id into v_device_operator;
    if v_device_operator is distinct from v_vehicle.operator_id
       or exists (select 1 from public.vehicle v where v.traccar_device_id = v_device)
       or exists (select 1 from public.shift s
                   where s.tracking_device_id = v_device and s.ended_at is null and s.operator_id <> v_vehicle.operator_id) then
      raise exception 'this device ID cannot be used for tracking';
    end if;

    -- Every shift changed below, before their crews: end_shift and the
    -- engine lock in that order too.
    perform 1 from public.shift s
     where s.tracking_device_id = v_device and (s.ended_at is null or s.ended_how = 'automatic')
     order by s.id
       for update;
    -- As online: only a shift of the caller, or on a bus they may drive.
    if exists (
      select 1 from public.shift s
       where s.tracking_device_id = v_device and s.started_at <= v_start
         and (s.ended_at is null or (s.ended_how = 'automatic' and s.ended_at > v_start))
         and s.started_by is distinct from v_uid
         and not private.can_drive(s.operator_id, s.vehicle_id)
    ) then
      raise exception 'not allowed to take over the shift this phone tracks in' using errcode = 'insufficient_privilege';
    end if;
    -- A phone is in one shift at a time. One it was in before ended when
    -- this one started, also if the engine has ended it later since; ...
    update public.shift_crew c set left_at = greatest(c.joined_at, v_start)
      from public.shift s
     where s.id = c.shift_id and s.tracking_device_id = v_device and s.started_at <= v_start
       and ((s.ended_at is null and c.left_at is null)
            or (s.ended_how = 'automatic' and s.ended_at > v_start and c.left_at = s.ended_at));
    update public.shift s
       set ended_at = v_start, ended_how = 'takeover', ended_by = v_uid
     where s.tracking_device_id = v_device and s.ended_at is null and s.started_at <= v_start
    returning s.id into v_before;
    update public.shift s set ended_at = v_start
     where s.tracking_device_id = v_device and s.started_at <= v_start
       and s.ended_how = 'automatic' and s.ended_at > v_start;
    -- ... and this one ended when the phone started a later one. The
    -- driver's own end still replaces that (end_shift).
    select min(s.started_at) into v_end
      from public.shift s where s.tracking_device_id = v_device and s.started_at > v_start;
  end if;

  insert into public.shift (id, operator_id, vehicle_id, vehicle_name, planned_shift_id, tracking_device_id,
                            started_by, started_at, takeover_of, started_offline, ended_at, ended_how)
  values (p_client_id, v_vehicle.operator_id, p_vehicle_id, v_vehicle.name,
          -- A plan deleted meanwhile is no reason to lose the shift.
          (select ps.id from public.planned_shift ps where ps.id = p_planned_shift_id and ps.operator_id = v_vehicle.operator_id),
          v_device, v_uid, v_start, v_before, true, v_end,
          case when v_end is not null then 'automatic'::public.shift_ended_how end);
  insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking, joined_at, left_at)
  values (v_vehicle.operator_id, p_client_id, v_uid, 'driver', v_device is not null, v_start, v_end);

  -- Start checks made with signal in the hour before the start; those made
  -- without come next (submit_checklist with this shift).
  for v_check in
    select c.id
      from public.checklist c
     where c.operator_id = v_vehicle.operator_id
       and c.moment = 'shift_start'
       and c.active
       and (
         not exists (select 1 from public.checklist_vehicle cv where cv.checklist_id = c.id)
         or exists (select 1 from public.checklist_vehicle cv where cv.checklist_id = c.id and cv.vehicle_id = p_vehicle_id)
       )
     order by c.sort_order, c.id
  loop
    v_record := private.shift_start_record(v_check.id, p_vehicle_id, v_uid, v_start);
    if v_record is null then
      v_missing := v_missing || v_check.id;
    else
      v_records := v_records || v_record;
    end if;
  end loop;
  update public.checklist_record set shift_id = p_client_id where id = any (v_records) and shift_id is null;

  insert into public.shift_overlap (operator_id, shift_id, other_shift_id)
  select v_vehicle.operator_id, p_client_id, s.id
    from public.shift s
   where s.operator_id = v_vehicle.operator_id and s.vehicle_id = p_vehicle_id and s.id <> p_client_id
     and s.started_at < coalesce(v_end, 'infinity') and (s.ended_at is null or s.ended_at > v_start)
     -- The same person on another phone is not two drivers.
     and s.started_by is distinct from v_uid;

  return jsonb_build_object(
    'status', 'started',
    'shift', private.shift_json(p_client_id),
    'checklists', to_jsonb(v_missing),
    'failed_checks', to_jsonb(array(
      select r.id
        from public.checklist_record r
       where r.operator_id = v_vehicle.operator_id
         and r.user_id = v_uid
         and r.moment = 'shift_start'
         and r.blocking_failed
         and r.confirmed_at is null
         and r.checked_at > v_start - private.shift_start_block_max_age()
       order by r.checked_at)),
    'open_shifts', coalesce((
      select jsonb_agg(private.open_shift_json(s.id) order by s.started_at, s.id)
        from public.shift s
       where s.vehicle_id = p_vehicle_id and s.ended_at is null and s.id <> p_client_id), '[]'::jsonb)
  );
end;
$$;

revoke execute on function private.start_shift_late(uuid, text, uuid, uuid, timestamptz) from public, anon, authenticated;

-- start_shift as in 20261207100000_wrong_bus.sql (see there for the checks,
-- the statuses and errors), with:
--
-- p_client_id   an ID made on the phone; it becomes the shift's ID. Sent
--               again by the same person: already_started with that shift,
--               also if it has ended (shift.ended_at). Another person's: 23505.
-- p_started_at  the driver started then, without signal (needs p_client_id,
--               else 22023). Kept between seven days ago and now. Returns
--               started with, besides the shift:
--                 checklists     start checklists the server has no run of
--                                yet: send the queued runs with p_shift_id
--                 failed_checks  the caller's failed start checks that nobody
--                                has confirmed (they would block an online start)
--                 open_shifts    other open shifts on this bus (as open_shift)
--               Never conflict, checklists_required or blocked; p_takeover
--               means nothing; an inactive vehicle and an unknown plan are
--               accepted. Errors as before: 42501, 22023 and P0001 for the
--               device ID.
-- A conflict also lists every open shift in the way (open_shifts); taking
-- over ends them all.
drop function public.start_shift(uuid, text, uuid, boolean);

create function public.start_shift(
  p_vehicle_id uuid,
  p_device_id text default null,
  p_planned_shift_id uuid default null,
  p_takeover boolean default false,
  p_client_id uuid default null,
  p_started_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_vehicle record;
  v_device text;
  v_device_operator uuid;
  v_open public.shift;
  v_dev_open public.shift;
  v_missing uuid[] := '{}';
  v_blocked uuid[] := '{}';
  v_records uuid[] := '{}';
  v_check record;
  v_last uuid;
  v_id uuid;
  v_ends uuid[] := '{}';
  v_known jsonb;
begin
  if v_uid is null then
    raise exception 'sign in to start a shift' using errcode = 'insufficient_privilege';
  end if;

  if p_started_at is not null and p_client_id is null then
    raise exception 'a start sent later needs the ID made on the phone' using errcode = 'invalid_parameter_value';
  end if;
  -- Sent again: the shift of the first time, also if it has ended since.
  v_known := private.shift_sent_before(p_client_id, v_uid);
  if v_known is not null then
    return v_known;
  end if;

  -- Serialises starts per vehicle.
  select v.id, v.operator_id, v.name, v.active, v.sign_in_required
    into v_vehicle
    from public.vehicle v
   where v.id = p_vehicle_id
     for update;
  if not found or not private.can_drive(v_vehicle.operator_id, p_vehicle_id) then
    raise exception 'not allowed to start a shift on this vehicle' using errcode = 'insufficient_privilege';
  end if;
  -- Sent twice at once: the other call committed while this one waited.
  v_known := private.shift_sent_before(p_client_id, v_uid);
  if v_known is not null then
    return v_known;
  end if;
  if p_started_at is not null then
    return private.start_shift_late(p_vehicle_id, p_device_id, p_planned_shift_id, p_client_id, p_started_at);
  end if;
  if not v_vehicle.active then
    raise exception 'vehicle is not active';
  end if;

  if p_planned_shift_id is not null and not exists (
    select 1 from public.planned_shift ps
     where ps.id = p_planned_shift_id and ps.operator_id = v_vehicle.operator_id
  ) then
    raise exception 'unknown planned shift' using errcode = 'invalid_parameter_value';
  end if;

  v_device := case when v_vehicle.sign_in_required then nullif(btrim(p_device_id), '') end;
  if v_device is not null then
    if not private.is_tracking_device_id(v_device) then
      raise exception 'invalid device ID' using errcode = 'invalid_parameter_value';
    end if;
    -- Serialises starts per phone. One error for every foreign device, so
    -- it reveals nothing about other operators.
    select td.operator_id into v_device_operator
      from public.tracking_device td where td.device_id = v_device for update;
    if (v_device_operator is not null and v_device_operator <> v_vehicle.operator_id)
       or exists (select 1 from public.vehicle v where v.traccar_device_id = v_device) then
      raise exception 'this device ID cannot be used for tracking';
    end if;
  end if;

  -- The vehicle's and the phone's open shifts, locked in ID order (two
  -- crossed takeovers must not deadlock), then read again.
  perform 1 from public.shift s
   where s.ended_at is null
     and (s.vehicle_id = p_vehicle_id or (v_device is not null and s.tracking_device_id = v_device))
   order by s.id
     for update;
  -- Two may be open on the vehicle (one started without signal): the
  -- caller's own with this phone first, then this phone's, then the oldest.
  select * into v_open from public.shift s
   where s.vehicle_id = p_vehicle_id and s.ended_at is null
   order by (s.started_by = v_uid and s.tracking_device_id is not distinct from v_device) desc nulls last,
            (s.tracking_device_id = v_device) desc nulls last, s.started_at, s.id
   limit 1;
  if v_device is not null then
    select * into v_dev_open from public.shift s
     where s.tracking_device_id = v_device and s.ended_at is null
       and s.id is distinct from v_open.id;
    -- A phone released by an editor may still be in another operator's
    -- open shift: the same generic error.
    if v_dev_open.id is not null and v_dev_open.operator_id <> v_vehicle.operator_id then
      raise exception 'this device ID cannot be used for tracking';
    end if;
    if v_dev_open.id is not null and not private.can_drive(v_dev_open.operator_id, v_dev_open.vehicle_id) then
      raise exception 'not allowed to take over the shift this phone tracks in' using errcode = 'insufficient_privilege';
    end if;
  end if;

  v_ends := array(
    select s.id from public.shift s
     where s.ended_at is null and (s.vehicle_id = p_vehicle_id or s.id = v_dev_open.id)
     order by s.id = v_open.id desc, s.started_at, s.id
  );

  if v_open.id is not null and v_dev_open.id is null and not p_takeover
     and v_open.started_by = v_uid and v_open.tracking_device_id is not distinct from v_device then
    return jsonb_build_object('status', 'already_started', 'shift', private.shift_json(v_open.id));
  end if;

  if not p_takeover and (v_open.id is not null or v_dev_open.id is not null) then
    return jsonb_build_object(
      'status', 'conflict',
      'reason', case when v_open.id is not null then 'vehicle_in_shift' else 'device_in_shift' end,
      'open_shift', private.open_shift_json(coalesce(v_open.id, v_dev_open.id)),
      'open_shifts', (select jsonb_agg(private.open_shift_json(e) order by o) from unnest(v_ends) with ordinality as x(e, o))
    );
  end if;

  -- Shift-start checklists of this vehicle: the caller's runs on it in the
  -- last hour, not yet linked to a shift.
  for v_check in
    select c.id
      from public.checklist c
     where c.operator_id = v_vehicle.operator_id
       and c.moment = 'shift_start'
       and c.active
       and (
         not exists (select 1 from public.checklist_vehicle cv where cv.checklist_id = c.id)
         or exists (select 1 from public.checklist_vehicle cv where cv.checklist_id = c.id and cv.vehicle_id = p_vehicle_id)
       )
     order by c.sort_order, c.id
  loop
    v_last := private.shift_start_record(v_check.id, p_vehicle_id, v_uid);
    if v_last is null then
      v_missing := v_missing || v_check.id;
    else
      v_records := v_records || v_last;
    end if;
    v_last := null;
  end loop;
  -- A blocking failure holds until an owner or editor confirms it, on every
  -- vehicle of the operator.
  v_blocked := array(
    select r.id
      from public.checklist_record r
     where r.operator_id = v_vehicle.operator_id
       and r.user_id = v_uid
       and r.moment = 'shift_start'
       and r.blocking_failed
       and r.confirmed_at is null
       and r.checked_at > now() - private.shift_start_block_max_age()
     order by r.checked_at
  );
  if cardinality(v_blocked) > 0 then
    return jsonb_build_object('status', 'blocked', 'records', to_jsonb(v_blocked));
  end if;
  if cardinality(v_missing) > 0 then
    return jsonb_build_object('status', 'checklists_required', 'checklists', to_jsonb(v_missing));
  end if;

  begin
    if p_takeover then
      update public.shift
         set ended_at = now(), ended_how = 'takeover', ended_by = v_uid
       where id = any (v_ends) and ended_at is null;
      update public.shift_crew
         set left_at = now()
       where shift_id = any (v_ends) and left_at is null;
    end if;

    if v_device is not null then
      insert into public.tracking_device (device_id, operator_id)
      values (v_device, v_vehicle.operator_id)
      on conflict (device_id) do update set last_used_at = now()
        where public.tracking_device.operator_id = excluded.operator_id
      returning operator_id into v_device_operator;
      if v_device_operator is distinct from v_vehicle.operator_id then
        -- Another operator bound it a moment ago.
        raise exception 'this device ID cannot be used for tracking';
      end if;
    end if;

    insert into public.shift (id, operator_id, vehicle_id, vehicle_name, planned_shift_id, tracking_device_id, started_by, takeover_of)
    values (coalesce(p_client_id, gen_random_uuid()), v_vehicle.operator_id, p_vehicle_id, v_vehicle.name, p_planned_shift_id, v_device, v_uid, coalesce(v_open.id, v_dev_open.id))
    returning id into v_id;
  exception when unique_violation then
    -- Another start with this phone or on this vehicle committed meanwhile.
    return jsonb_build_object('status', 'conflict', 'reason', 'concurrent_start', 'open_shift', null);
  end;

  insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking)
  values (v_vehicle.operator_id, v_id, v_uid, 'driver', v_device is not null);

  -- An alcohol check reused from an ended shift stays linked to that shift.
  update public.checklist_record set shift_id = v_id where id = any (v_records) and shift_id is null;

  return jsonb_build_object('status', 'started', 'shift', private.shift_json(v_id));
end;
$$;

comment on function public.start_shift(uuid, text, uuid, boolean, uuid, timestamptz) is
  'Starts the caller''s shift on a vehicle; the phone (Traccar device ID) tracks during it. p_client_id: the shift''s ID, made on the phone (sending twice makes one shift). p_started_at: started then without signal. Returns status started | already_started | conflict | checklists_required | blocked.';

revoke execute on function public.start_shift(uuid, text, uuid, boolean, uuid, timestamptz) from public, anon;
grant execute on function public.start_shift(uuid, text, uuid, boolean, uuid, timestamptz) to authenticated;

-- As in 20261207100000_wrong_bus.sql; the new vehicle may have more than one
-- open shift.
create or replace function public.change_shift_vehicle(
  p_shift_id uuid,
  p_vehicle_id uuid,
  p_device_id text default null,
  p_takeover boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_shift public.shift;
  v_role public.crew_role;
  v_vehicle record;
  v_device text;
  v_device_operator uuid;
  v_open public.shift;
  v_dev_open public.shift;
  v_missing uuid[] := '{}';
  v_records uuid[] := '{}';
  v_blocked uuid[] := '{}';
  v_check record;
  v_last uuid;
  v_change uuid;
  v_ends uuid[] := '{}';
begin
  select * into v_shift from public.shift s where s.id = p_shift_id;
  if v_shift.id is not null then
    select c.role into v_role from public.shift_crew c
     where c.shift_id = p_shift_id and c.user_id = v_uid and c.left_at is null;
  end if;
  if v_uid is null or v_shift.id is null
     or not (private.can_edit(v_shift.operator_id)
             or (v_role is not distinct from 'driver' and private.is_staff(v_shift.operator_id))) then
    raise exception 'not allowed to change this shift''s vehicle' using errcode = 'insufficient_privilege';
  end if;

  -- Serialises with start_shift on the new vehicle (same lock order:
  -- vehicle, then open shifts in ID order).
  select v.id, v.operator_id, v.name, v.active, v.sign_in_required
    into v_vehicle
    from public.vehicle v
   where v.id = p_vehicle_id and v.operator_id = v_shift.operator_id
     for update;
  if not found or not private.can_drive(v_shift.operator_id, p_vehicle_id) then
    raise exception 'not allowed to drive this vehicle' using errcode = 'insufficient_privilege';
  end if;
  if not v_vehicle.active then
    raise exception 'vehicle is not active';
  end if;

  v_device := case when v_vehicle.sign_in_required
                then coalesce(nullif(btrim(p_device_id), ''), v_shift.tracking_device_id) end;
  if v_device is not null then
    if not private.is_tracking_device_id(v_device) then
      raise exception 'invalid device ID' using errcode = 'invalid_parameter_value';
    end if;
    select td.operator_id into v_device_operator
      from public.tracking_device td where td.device_id = v_device for update;
    if (v_device_operator is not null and v_device_operator <> v_shift.operator_id)
       or exists (select 1 from public.vehicle v where v.traccar_device_id = v_device) then
      raise exception 'this device ID cannot be used for tracking';
    end if;
  end if;

  perform 1 from public.shift s
   where s.ended_at is null
     and (s.id = p_shift_id or s.vehicle_id = p_vehicle_id
          or (v_device is not null and s.tracking_device_id = v_device))
   order by s.id
     for update;
  select * into v_shift from public.shift s where s.id = p_shift_id;
  if v_shift.ended_at is not null then
    raise exception 'the shift has ended';
  end if;
  if v_shift.vehicle_id = p_vehicle_id then
    return jsonb_build_object('status', 'unchanged', 'shift', private.shift_json(p_shift_id));
  end if;
  -- Another change of this shift moved its phone meanwhile: ask again.
  if v_vehicle.sign_in_required and nullif(btrim(p_device_id), '') is null
     and v_device is distinct from v_shift.tracking_device_id then
    return jsonb_build_object('status', 'conflict', 'reason', 'concurrent_start', 'open_shift', null);
  end if;

  select * into v_open from public.shift s
   where s.vehicle_id = p_vehicle_id and s.ended_at is null and s.id <> p_shift_id
   order by (s.tracking_device_id = v_device) desc nulls last, s.started_at, s.id
   limit 1;
  if v_device is not null then
    select * into v_dev_open from public.shift s
     where s.tracking_device_id = v_device and s.ended_at is null
       and s.id <> p_shift_id and s.id is distinct from v_open.id;
    if v_dev_open.id is not null and v_dev_open.operator_id <> v_shift.operator_id then
      raise exception 'this device ID cannot be used for tracking';
    end if;
    if v_dev_open.id is not null and not private.can_drive(v_dev_open.operator_id, v_dev_open.vehicle_id) then
      raise exception 'not allowed to take over the shift this phone tracks in' using errcode = 'insufficient_privilege';
    end if;
  end if;
  v_ends := array(
    select s.id from public.shift s
     where s.ended_at is null and s.id <> p_shift_id and (s.vehicle_id = p_vehicle_id or s.id = v_dev_open.id)
     order by s.id = v_open.id desc, s.started_at, s.id
  );
  if not p_takeover and (v_open.id is not null or v_dev_open.id is not null) then
    return jsonb_build_object(
      'status', 'conflict',
      'reason', case when v_open.id is not null then 'vehicle_in_shift' else 'device_in_shift' end,
      'open_shift', private.open_shift_json(coalesce(v_open.id, v_dev_open.id)),
      'open_shifts', (select jsonb_agg(private.open_shift_json(e) order by o) from unnest(v_ends) with ordinality as x(e, o))
    );
  end if;

  -- Shift-start checklists of the new vehicle the shift has no record of.
  for v_check in
    select c.id
      from public.checklist c
     where c.operator_id = v_shift.operator_id
       and c.moment = 'shift_start'
       and c.active
       and (
         not exists (select 1 from public.checklist_vehicle cv where cv.checklist_id = c.id)
         or exists (select 1 from public.checklist_vehicle cv where cv.checklist_id = c.id and cv.vehicle_id = p_vehicle_id)
       )
       and not exists (
         select 1 from public.checklist_record r
          where r.checklist_id = c.id
            and not r.blocking_failed
            and (
              (r.shift_id = p_shift_id and (c.template = 'alcohol_check' or r.vehicle_id = p_vehicle_id))
              -- The alcohol check that let this shift start, reused from an
              -- ended shift (it stays linked there).
              or (c.template = 'alcohol_check'
                  and r.user_id = v_shift.started_by
                  and r.moment = 'shift_start'
                  and r.checked_at <= v_shift.started_at
                  and r.checked_at > v_shift.started_at - private.shift_start_check_max_age())
            )
       )
     order by c.sort_order, c.id
  loop
    v_last := private.shift_start_record(v_check.id, p_vehicle_id, v_shift.started_by);
    if v_last is null then
      v_missing := v_missing || v_check.id;
    else
      v_records := v_records || v_last;
    end if;
  end loop;
  v_blocked := array(
    select r.id
      from public.checklist_record r
     where r.operator_id = v_shift.operator_id
       and r.user_id = v_shift.started_by
       and r.moment = 'shift_start'
       and r.blocking_failed
       and r.confirmed_at is null
       and r.checked_at > now() - private.shift_start_block_max_age()
     order by r.checked_at
  );
  if cardinality(v_blocked) > 0 then
    return jsonb_build_object('status', 'blocked', 'records', to_jsonb(v_blocked));
  end if;
  if cardinality(v_missing) > 0 then
    return jsonb_build_object('status', 'checklists_required', 'checklists', to_jsonb(v_missing));
  end if;

  begin
    if p_takeover then
      update public.shift
         set ended_at = now(), ended_how = 'takeover', ended_by = v_uid
       where id = any (v_ends) and ended_at is null;
      update public.shift_crew
         set left_at = now()
       where shift_id = any (v_ends) and left_at is null;
    end if;

    if v_device is not null then
      insert into public.tracking_device (device_id, operator_id)
      values (v_device, v_shift.operator_id)
      on conflict (device_id) do update set last_used_at = now()
        where public.tracking_device.operator_id = excluded.operator_id
      returning operator_id into v_device_operator;
      if v_device_operator is distinct from v_shift.operator_id then
        raise exception 'this device ID cannot be used for tracking';
      end if;
    end if;

    update public.shift
       set vehicle_id = p_vehicle_id, vehicle_name = v_vehicle.name, tracking_device_id = v_device
     where id = p_shift_id;
  exception when unique_violation then
    -- Another start on the new vehicle or with this phone committed meanwhile.
    return jsonb_build_object('status', 'conflict', 'reason', 'concurrent_start', 'open_shift', null);
  end;

  -- The driver who started the shift tracks with the phone (if any).
  update public.shift_crew
     set tracking = (v_device is not null and user_id = v_shift.started_by and role = 'driver' and left_at is null)
   where shift_id = p_shift_id
     and tracking is distinct from (v_device is not null and user_id = v_shift.started_by and role = 'driver' and left_at is null);

  insert into public.shift_vehicle_change (
    operator_id, shift_id, from_vehicle_id, from_vehicle_name, to_vehicle_id, to_vehicle_name, changed_by, takeover_of
  ) values (
    v_shift.operator_id, p_shift_id, v_shift.vehicle_id, v_shift.vehicle_name, p_vehicle_id, v_vehicle.name, v_uid,
    coalesce(v_open.id, v_dev_open.id)
  )
  returning id into v_change;

  update public.checklist_record set shift_id = p_shift_id where id = any (v_records) and shift_id is null;

  return jsonb_build_object('status', 'changed', 'shift', private.shift_json(p_shift_id), 'change_id', v_change);
end;
$$;

-- -----------------------------------------------------------------------------
-- Checks of a shift started without signal
-- -----------------------------------------------------------------------------

-- As in 20270207100000_offline_end_followups.sql, with the time of its
-- start checks.
create or replace function public.submit_checklist(
  p_checklist_id uuid,
  p_vehicle_id uuid,
  p_answers jsonb,
  p_shift_id uuid default null,
  p_trip_instance_id uuid default null,
  p_device_id text default null,
  p_client_id uuid default null,
  p_checked_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_list public.checklist;
  v_vehicle_name text;
  v_shift public.shift;
  v_item public.checklist_item;
  v_value jsonb;
  v_ok boolean;
  v_answers jsonb := '[]';
  v_failed uuid[] := '{}';
  v_blocking boolean := false;
  v_device text := nullif(btrim(p_device_id), '');
  v_unknown text;
  v_type text;
  v_id uuid;
  v_checked_at timestamptz;
  v_known public.checklist_record;
  -- When the check was made: the phone's time for a run sent later (no
  -- signal), within the last day; never in the future.
  -- Shift-start runs always now (the start needs the server anyway, and the
  -- alcohol block counts from the check), except for a shift started without
  -- signal: those keep the phone's time too, from an hour before its start.
  -- With the app's run ID (queued on the phone, server#350): up to 7 days.
  v_at timestamptz := least(clock_timestamp(), greatest(coalesce(p_checked_at, clock_timestamp()),
    clock_timestamp() - case when p_client_id is null then interval '24 hours' else interval '7 days' end));
begin
  select * into v_list from public.checklist c where c.id = p_checklist_id;
  if v_uid is null or v_list.id is null or not private.is_staff(v_list.operator_id) then
    raise exception 'not allowed to run this checklist' using errcode = 'insufficient_privilege';
  end if;

  -- Sent again (the reply was lost): the first run's result, nothing new.
  if p_client_id is not null then
    select * into v_known from public.checklist_record r where r.client_id = p_client_id;
    if v_known.id is not null then
      if v_known.checklist_id is distinct from p_checklist_id or v_known.shift_id is distinct from p_shift_id then
        raise exception 'checklist run ID already used' using errcode = 'unique_violation';
      end if;
      return private.checklist_record_result(v_known, v_uid);
    end if;
  end if;
  if not v_list.active then
    raise exception 'checklist is not active' using errcode = 'invalid_parameter_value';
  end if;

  select v.name into v_vehicle_name from public.vehicle v
   where v.id = p_vehicle_id and v.operator_id = v_list.operator_id;
  if v_vehicle_name is null then
    raise exception 'unknown vehicle' using errcode = 'invalid_parameter_value';
  end if;
  if exists (select 1 from public.checklist_vehicle cv where cv.checklist_id = p_checklist_id)
     and not exists (select 1 from public.checklist_vehicle cv where cv.checklist_id = p_checklist_id and cv.vehicle_id = p_vehicle_id) then
    raise exception 'checklist does not apply to this vehicle' using errcode = 'invalid_parameter_value';
  end if;

  if p_shift_id is not null then
    select * into v_shift from public.shift s where s.id = p_shift_id and s.operator_id = v_list.operator_id;
    if v_shift.id is null or v_shift.vehicle_id <> p_vehicle_id then
      raise exception 'unknown shift for this vehicle' using errcode = 'invalid_parameter_value';
    end if;
    if not (private.can_edit(v_list.operator_id) or private.is_shift_crew(p_shift_id)) then
      raise exception 'not on this shift''s crew' using errcode = 'insufficient_privilege';
    end if;
  elsif v_list.moment <> 'shift_start' then
    raise exception 'a shift is required for this checklist' using errcode = 'invalid_parameter_value';
  end if;

  if v_list.moment = 'shift_start' then
    if p_client_id is not null and v_shift.started_offline then
      v_at := greatest(v_at, v_shift.started_at - private.shift_start_check_max_age());
    else
      v_at := clock_timestamp();
    end if;
  -- Another queued run is not dated before the shift it names started.
  elsif v_shift.id is not null then
    v_at := greatest(v_at, least(v_shift.started_at, clock_timestamp()));
  end if;

  if p_trip_instance_id is not null and not exists (
    select 1 from public.trip_instance ti where ti.id = p_trip_instance_id and ti.operator_id = v_list.operator_id
  ) then
    raise exception 'unknown trip' using errcode = 'invalid_parameter_value';
  end if;
  if v_device is not null and not private.is_device_id(v_device) then
    raise exception 'invalid device ID' using errcode = 'invalid_parameter_value';
  end if;

  if p_answers is null or jsonb_typeof(p_answers) <> 'object' then
    raise exception 'answers must be an object keyed by item ID' using errcode = 'invalid_parameter_value';
  end if;
  select k into v_unknown
    from jsonb_object_keys(p_answers) k
   where not exists (select 1 from public.checklist_item i where i.checklist_id = p_checklist_id and i.id::text = k)
   limit 1;
  if v_unknown is not null then
    raise exception 'answer for an unknown item' using errcode = 'invalid_parameter_value';
  end if;

  for v_item in
    select * from public.checklist_item i where i.checklist_id = p_checklist_id order by i.position, i.id
  loop
    v_value := p_answers -> v_item.id::text;
    -- null and blank text count as not answered.
    if v_value = 'null'::jsonb or (jsonb_typeof(v_value) = 'string' and btrim(v_value #>> '{}') = '') then
      v_value := null;
    end if;
    if v_value is null then
      if v_item.required then
        raise exception 'missing answer for item %', v_item.id using errcode = 'invalid_parameter_value';
      end if;
      -- An unanswered optional item passes, unless it blocks the start.
      -- Exception: the alcohol check's detector reading (no detector, no
      -- reading); a reading given above 0.00 still fails and blocks.
      v_ok := not v_item.blocks_start
        or (v_list.template is not distinct from 'alcohol_check' and v_item.key is not distinct from 'reading'
            and v_item.kind = 'number');
    else
      v_type := 'string';
      if v_item.kind = 'yes_no' then
        v_type := 'boolean';
      elsif v_item.kind = 'number' then
        v_type := 'number';
      end if;
      if jsonb_typeof(v_value) <> v_type
         or (v_item.kind = 'choice' and not exists (
           select 1 from jsonb_array_elements(v_item.options) o where o -> 'value' = v_value
         )) then
        raise exception 'invalid answer for item %', v_item.id using errcode = 'invalid_parameter_value';
      end if;
      v_ok := case v_item.kind
        when 'yes_no' then v_item.expected is null or v_value = v_item.expected
        when 'number' then (v_item.expected -> 'min' is null or (v_value::text)::numeric >= (v_item.expected ->> 'min')::numeric)
                       and (v_item.expected -> 'max' is null or (v_value::text)::numeric <= (v_item.expected ->> 'max')::numeric)
        when 'choice' then v_item.expected is null or v_item.expected @> jsonb_build_array(v_value)
        else true
      end;
    end if;

    if not v_ok then
      v_failed := v_failed || v_item.id;
      v_blocking := v_blocking or v_item.blocks_start;
    end if;
    v_answers := v_answers || jsonb_build_array(jsonb_build_object(
      'item_id', v_item.id,
      'key', v_item.key,
      'label', v_item.label,
      'kind', v_item.kind,
      'value', coalesce(v_value, 'null'::jsonb),
      'ok', v_ok
    ));
  end loop;

  begin
    insert into public.checklist_record (
      operator_id, checklist_id, checklist_name, template, moment, shift_id, vehicle_id, vehicle_name,
      trip_instance_id, user_id, user_name, device_id, answers, passed, blocking_failed, checked_at, client_id
    ) values (
      v_list.operator_id, v_list.id, v_list.name, v_list.template, v_list.moment, p_shift_id, p_vehicle_id, v_vehicle_name,
      p_trip_instance_id, v_uid, private.staff_display_name(v_uid), v_device, v_answers,
      cardinality(v_failed) = 0, v_blocking, v_at, p_client_id
    )
    returning id, checked_at into v_id, v_checked_at;
  exception when unique_violation then
    -- The same run sent twice at once: the other call wrote it.
    select * into v_known from public.checklist_record r where r.client_id = p_client_id;
    if v_known.id is null then
      raise;
    end if;
    return private.checklist_record_result(v_known, v_uid);
  end;

  -- Short alcohol check (self-declaration): a passing run clears the
  -- caller's earlier failed short runs of the last 24 hours that failed on
  -- the "no alcohol" question only, not on a reading (a mistaken "no").
  -- Both records stay; the earlier one points to this one. The full legal
  -- check keeps the rule that someone else confirms.
  if v_list.template = 'alcohol_check' and v_list.template_kind = 'short' and v_list.moment = 'shift_start'
     and cardinality(v_failed) = 0
     -- What was asked, not the checklist row (the kind may change meanwhile).
     and v_answers @> '[{"key": "no_alcohol"}]' then
    update public.checklist_record r
       set confirmed_by = v_uid, confirmed_at = v_checked_at, cleared_by_record_id = v_id
     where r.operator_id = v_list.operator_id
       and r.user_id = v_uid
       and r.template = 'alcohol_check'
       and r.template_kind = 'short'
       and r.moment = 'shift_start'
       and r.blocking_failed
       and r.confirmed_at is null
       and r.checked_at > now() - private.shift_start_block_max_age()
       and r.checked_at < v_checked_at
       and not exists (
         select 1 from jsonb_array_elements(r.answers) a
          where a ->> 'key' is distinct from 'no_alcohol' and a -> 'ok' = 'false'::jsonb
       );
  end if;

  return jsonb_build_object(
    'id', v_id,
    'passed', cardinality(v_failed) = 0,
    'blocking_failed', v_blocking,
    'failed_items', to_jsonb(v_failed)
  );
end;
$$;

create or replace function public.bus_submit_checklist(
  p_user_id uuid,
  p_checklist_id uuid,
  p_answers jsonb,
  p_shift_id uuid default null,
  p_trip_instance_id uuid default null,
  p_client_id uuid default null,
  p_checked_at timestamptz default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_screen public.bus_screen := private.my_bus_screen();
  v_claims text;
  v_result jsonb;
begin
  if p_shift_id is not null then
    if p_user_id is distinct from private.bus_recent_shift_driver(v_screen, p_shift_id) then
      raise exception 'not the driver of this shift' using errcode = 'insufficient_privilege';
    end if;
    -- An ended shift: only a run queued on the screen (with its ID), never
    -- a shift-start check (the alcohol check and its block are today's
    -- crew's, with an open shift or none), except of a shift started without
    -- signal, whose checks come after its start.
    if exists (
      select 1 from public.shift s
       where s.id = p_shift_id and s.ended_at is not null
         and (p_client_id is null
              or (not s.started_offline
                  and exists (select 1 from public.checklist c where c.id = p_checklist_id and c.moment = 'shift_start')))
    ) then
      raise exception 'not an open shift of this bus' using errcode = 'insufficient_privilege';
    end if;
  else
    perform private.bus_crew_member(v_screen, p_user_id);
  end if;
  v_claims := private.bus_act_as(p_user_id);
  v_result := public.submit_checklist(p_checklist_id, v_screen.vehicle_id, p_answers, p_shift_id, p_trip_instance_id, v_screen.device_id, p_client_id, p_checked_at);
  perform private.bus_act_end(v_claims);
  return v_result;
end;
$$;

-- -----------------------------------------------------------------------------
-- Bus screens
-- -----------------------------------------------------------------------------

-- The bus's open shift: the screen's own, else the oldest.
create function private.bus_open_shift(p_screen public.bus_screen)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select s.id from public.shift s
   where s.vehicle_id = p_screen.vehicle_id and s.ended_at is null
   order by (s.tracking_device_id = p_screen.device_id) desc nulls last, s.started_at, s.id
   limit 1
$$;

revoke execute on function private.bus_open_shift(public.bus_screen) from public, anon, authenticated;

-- As in 20270126100000_bus_screen.sql.
create or replace function public.bus_screen_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_screen public.bus_screen := private.my_bus_screen();
  v_open uuid;
begin
  v_open := private.bus_open_shift(v_screen);
  return jsonb_build_object(
    'device_id', v_screen.device_id,
    'vehicle', (select jsonb_build_object('id', v.id, 'name', v.name, 'sign_in_required', v.sign_in_required, 'active', v.active)
                  from public.vehicle v where v.id = v_screen.vehicle_id),
    'operator', (select jsonb_build_object('id', o.id, 'name', o.name, 'timezone', o.timezone)
                   from public.operator o where o.id = v_screen.operator_id),
    'crew', coalesce((
      select jsonb_agg(jsonb_build_object(
               'user_id', c.user_id, 'name', c.name,
               'planned_shift_id', c.planned_shift_id, 'starts_at', c.starts_at, 'ends_at', c.ends_at)
             order by c.starts_at nulls last, c.name nulls last, c.user_id)
        from private.bus_crew(v_screen) c), '[]'::jsonb),
    'open_shift', case when v_open is null then null
                       else private.shift_json(v_open) || private.open_shift_json(v_open) end
  );
end;
$$;

-- As in 20270127100000_bus_screen_trips.sql.
create or replace function public.bus_trips_today(p_user_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_screen public.bus_screen := private.my_bus_screen();
  v_open uuid;
  v_claims text;
  v_result jsonb;
begin
  v_open := private.bus_open_shift(v_screen);
  if not exists (
    select 1 from public.shift_crew c
     where c.shift_id = v_open and c.user_id = p_user_id and c.left_at is null
  ) then
    perform private.bus_crew_member(v_screen, p_user_id);
  end if;
  v_claims := private.bus_act_as(p_user_id);
  v_result := public.vehicle_trips_today(v_screen.operator_id);
  perform private.bus_act_end(v_claims);
  return v_result
    || jsonb_build_object(
         'vehicles', coalesce((
           select jsonb_agg(v) from jsonb_array_elements(v_result -> 'vehicles') v
            where v ->> 'vehicle_id' = v_screen.vehicle_id::text), '[]'::jsonb),
         'planned_shift', case when v_result -> 'planned_shift' ->> 'vehicle_id' = v_screen.vehicle_id::text
                               then v_result -> 'planned_shift' end);
end;
$$;

create or replace function public.bus_end_trip_early(p_trip_instance_id uuid, p_reason public.trip_end_reason default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_screen public.bus_screen := private.my_bus_screen();
  v_open uuid;
  v_driver uuid;
  v_claims text;
  v_result jsonb;
begin
  v_open := private.bus_open_shift(v_screen);
  if v_open is null then
    raise exception 'this bus has no open shift' using errcode = 'insufficient_privilege';
  end if;
  -- Locked, so Office cannot move the trip to another bus before
  -- end_trip_early locks it again.
  if not exists (
    select 1
      from public.trip_instance ti
      join public.operator o on o.id = ti.operator_id
      left join public.trip t on t.id = ti.trip_id and ti.kind = 'scheduled'
     where ti.id = p_trip_instance_id
       and ti.operator_id = v_screen.operator_id
       and coalesce(ti.vehicle_id, t.vehicle_id) = v_screen.vehicle_id
       and (ti.status = 'active'
            or ti.service_date between (now() at time zone o.timezone)::date - 1 and (now() at time zone o.timezone)::date)
       for update of ti
  ) then
    raise exception 'not a trip of this bus today' using errcode = 'insufficient_privilege';
  end if;
  v_driver := private.bus_shift_driver(v_screen, v_open);
  v_claims := private.bus_act_as(v_driver);
  v_result := public.end_trip_early(p_trip_instance_id, p_reason);
  perform private.bus_act_end(v_claims);
  return v_result;
end;
$$;

-- As in 20270126100000_bus_screen.sql, with a start sent later (start_shift).
drop function public.bus_start_shift(uuid, uuid, boolean);

create function public.bus_start_shift(p_user_id uuid, p_planned_shift_id uuid default null, p_takeover boolean default false,
  p_client_id uuid default null, p_started_at timestamptz default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_screen public.bus_screen := private.my_bus_screen();
  v_claims text;
  v_result jsonb;
  -- As start_shift keeps it: never in the future.
  v_start timestamptz := least(p_started_at, now());
begin
  -- A start sent later: also someone planned on this bus on that day.
  if p_started_at is null or not exists (
    select 1
      from public.planned_shift ps
      join public.staff_role sr on sr.operator_id = ps.operator_id and sr.user_id = ps.user_id
      join public.operator o on o.id = ps.operator_id
     where ps.operator_id = v_screen.operator_id and ps.vehicle_id = v_screen.vehicle_id and ps.user_id = p_user_id
       and v_start > now() - interval '7 days'
       and (ps.service_date = (v_start at time zone o.timezone)::date
            or (ps.service_date = (v_start at time zone o.timezone)::date - 1 and ps.ends_at > v_start))
  ) then
    perform private.bus_crew_member(v_screen, p_user_id);
  end if;
  v_claims := private.bus_act_as(p_user_id);
  v_result := public.start_shift(v_screen.vehicle_id, v_screen.device_id, p_planned_shift_id, p_takeover, p_client_id, p_started_at);
  perform private.bus_act_end(v_claims);
  if v_result ->> 'status' = 'started' then
    update public.shift set bus_screen = true where id = (v_result -> 'shift' ->> 'id')::uuid;
  end if;
  return v_result;
end;
$$;

comment on function public.bus_start_shift(uuid, uuid, boolean, uuid, timestamptz) is
  'A bus screen: start_shift for the picked driver, on this bus, with the screen''s device.';

revoke execute on function public.bus_start_shift(uuid, uuid, boolean, uuid, timestamptz) from public, anon;
grant execute on function public.bus_start_shift(uuid, uuid, boolean, uuid, timestamptz) to authenticated;
