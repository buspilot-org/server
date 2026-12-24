-- A note also if the other driver changed buses before the late start or end
-- arrived (server#418).
--
-- start_shift (a start sent later) and end_shift (the driver's later end)
-- recorded a pair in shift_overlap only if the other shift was on that bus
-- at that moment. Now both look at the stretches the two shifts really spent
-- on each bus (private.shift_stretches, 20270228100000). end_shift does it
-- also when the driver's end is earlier than the automatic one: late
-- positions may have moved that one on (the engine). Nothing else changes in
-- the two functions. Pairs missed before are not added, and a bus deleted
-- before the start or end arrives gives none.

-- Records the shifts of other drivers that were on one bus with this one at
-- the same time, however short: a later end can still make it longer, and
-- shift_overlap_note applies the limit. A pair is kept once, whichever of
-- the two came late, also after it was put away. For start_shift_late and
-- end_shift, which have checked the caller.
create function private.record_shift_overlaps(p_shift_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.shift_overlap (operator_id, shift_id, other_shift_id)
  select m.operator_id, m.id, s.id
    from public.shift m
    join public.shift s
      on s.operator_id = m.operator_id and s.id <> m.id
     -- The same person on another phone is not two drivers.
     and s.started_by is distinct from m.started_by
     and s.started_at < coalesce(m.ended_at, 'infinity') and (s.ended_at is null or s.ended_at > m.started_at)
   where m.id = p_shift_id
     and exists (
       select 1
         from private.shift_stretches(m.id) a
         join private.shift_stretches(s.id) b on b.vehicle_id = a.vehicle_id
        where greatest(a.from_at, b.from_at) < coalesce(least(a.left_at, b.left_at), 'infinity'))
     and not exists (select 1 from public.shift_overlap o where o.shift_id = s.id and o.other_shift_id = m.id)
  on conflict (shift_id, other_shift_id) do nothing
$$;

comment on function private.record_shift_overlaps(uuid) is
  'Records in shift_overlap the other drivers'' shifts that were on one bus with this shift at the same time. For start_shift_late and end_shift.';

revoke execute on function private.record_shift_overlaps(uuid) from public, anon, authenticated;

-- As in 20270224110000_start_shift_offline.sql, but for the recording.
create or replace function private.start_shift_late(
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

  perform private.record_shift_overlaps(p_client_id);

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

-- As in 20270224120000_driver_end_wins.sql, but for the recording.
create or replace function public.end_shift(p_shift_id uuid, p_ended_at timestamptz default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_shift public.shift;
  v_role public.crew_role;
  v_end timestamptz;
  v_next timestamptz;
begin
  select * into v_shift from public.shift s where s.id = p_shift_id for update;
  if v_shift.id is not null then
    select c.role into v_role from public.shift_crew c where c.shift_id = p_shift_id and c.user_id = v_uid;
  end if;
  if v_uid is null or v_shift.id is null
     or not (private.can_edit(v_shift.operator_id) or (v_role is not null and private.is_staff(v_shift.operator_id))) then
    raise exception 'not allowed to end this shift' using errcode = 'insufficient_privilege';
  end if;

  v_end := least(now(), greatest(v_shift.started_at, coalesce(p_ended_at, now())));

  if v_shift.ended_at is not null then
    -- The engine ended it by itself (no signal) before the driver's end
    -- reached us: the driver's time counts, earlier or later. A time more
    -- than 16 hours after the start is a forgotten shift; else a later one
    -- goes at most to where the phone's or the driver's next shift starts.
    if v_end > v_shift.started_at + interval '16 hours' then
      v_end := v_shift.ended_at;
    elsif v_end > v_shift.ended_at then
      select min(n.started_at) into v_next
        from public.shift n
       where n.id <> p_shift_id and n.started_at > v_shift.started_at
         and (n.tracking_device_id = v_shift.tracking_device_id or n.started_by = v_shift.started_by);
      v_end := greatest(v_shift.ended_at, least(v_end, v_next));
    end if;
    if v_shift.ended_how = 'automatic' and p_ended_at is not null and v_end <> v_shift.ended_at
       and (v_role = 'driver' or private.can_edit(v_shift.operator_id)) then
      update public.shift
         set ended_at = v_end, ended_how = 'by_hand', ended_by = v_uid
       where id = p_shift_id;
      -- Later: the driver leaves then; an assistant at the latest when their
      -- own next shift starts.
      update public.shift_crew c
         set left_at = case when v_end < v_shift.ended_at or c.role = 'driver' then greatest(c.joined_at, v_end)
                            else greatest(v_shift.ended_at, least(v_end, (
                              select min(o.joined_at) from public.shift_crew o
                               where o.user_id = c.user_id and o.shift_id <> c.shift_id and o.joined_at > c.joined_at))) end
       where c.shift_id = p_shift_id and c.left_at = v_shift.ended_at;
      -- Another driver had the bus by then: both shifts stay, and the office
      -- gets the same quiet note as for a start without signal.
      perform private.record_shift_overlaps(p_shift_id);
      return jsonb_build_object('status', 'ended', 'shift', private.shift_json(p_shift_id));
    end if;
    return jsonb_build_object('status', 'already_ended', 'shift', private.shift_json(p_shift_id));
  end if;

  if v_role = 'assistant' and not private.can_edit(v_shift.operator_id) then
    update public.shift_crew set left_at = greatest(joined_at, v_end)
     where shift_id = p_shift_id and user_id = v_uid and left_at is null;
    return jsonb_build_object('status', 'left', 'shift', private.shift_json(p_shift_id));
  end if;

  update public.shift
     set ended_at = v_end, ended_how = 'by_hand', ended_by = v_uid
   where id = p_shift_id;
  update public.shift_crew set left_at = greatest(joined_at, v_end) where shift_id = p_shift_id and left_at is null;
  return jsonb_build_object('status', 'ended', 'shift', private.shift_json(p_shift_id));
end;
$$;
