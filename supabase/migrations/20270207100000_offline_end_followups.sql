-- Ending a shift without signal, follow-ups (server#350):
-- - a run sent with the app's ID (queued on the phone) keeps its check time
--   for up to 7 days (others: 24 hours, as before);
-- - a bus screen still sends the queued end-of-shift check and end for its
--   bus's shift that ended within a day (the engine may end it for lack of
--   positions first), as that shift's driver.

-- -----------------------------------------------------------------------------
-- submit_checklist (latest: 20270206100000_offline_shift_end.sql): the
-- time of a queued run. Contract unchanged.
-- -----------------------------------------------------------------------------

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
  -- Shift-start runs always now: the start needs the server anyway, and
  -- the alcohol block counts from the check.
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
  if v_list.moment = 'shift_start' then
    v_at := clock_timestamp();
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

  -- A queued run is not dated before the shift it names started.
  if v_shift.id is not null then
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

-- -----------------------------------------------------------------------------
-- Bus screens: the driver of the bus's open shift, or of its shift that
-- ended within a day (for the queued check and end only).
-- -----------------------------------------------------------------------------

-- The driver of this bus's shift p_shift_id: open, or ended within the last
-- 24 hours and started on a bus screen. The person who started it first
-- (the driver; only assistants leave an open shift), else a driver, else an
-- assistant. The 24 hours count from the end as recorded: the app sends a
-- queued check before the end, which may move the end earlier.
create function private.bus_recent_shift_driver(p_screen public.bus_screen, p_shift_id uuid)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_driver uuid;
begin
  select c.user_id into v_driver
    from public.shift s
    join public.shift_crew c on c.shift_id = s.id and (c.left_at is null or s.ended_at is not null)
   where s.id = p_shift_id and s.vehicle_id = p_screen.vehicle_id
     and (s.ended_at is null or (s.bus_screen and s.ended_at > now() - interval '24 hours'))
   order by c.user_id is distinct from s.started_by, c.role <> 'driver', c.joined_at, c.user_id
   limit 1;
  if v_driver is null then
    raise exception 'not a shift of this bus' using errcode = 'insufficient_privilege';
  end if;
  return v_driver;
end;
$$;

revoke execute on function private.bus_recent_shift_driver(public.bus_screen, uuid) from public;

-- submit_checklist for the picked driver (before the shift) or the driver
-- of this bus's shift (open, or ended within a day), with the screen's
-- device.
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
    -- crew's, with an open shift or none).
    if exists (select 1 from public.shift s where s.id = p_shift_id and s.ended_at is not null)
       and (p_client_id is null or exists (
         select 1 from public.checklist c where c.id = p_checklist_id and c.moment = 'shift_start')) then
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

-- end_shift for this bus's shift (open, or ended within a day: the
-- driver's earlier time replaces an automatic end), as its driver.
create or replace function public.bus_end_shift(p_shift_id uuid, p_ended_at timestamptz default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_screen public.bus_screen := private.my_bus_screen();
  v_driver uuid := private.bus_recent_shift_driver(v_screen, p_shift_id);
  v_claims text;
  v_result jsonb;
begin
  v_claims := private.bus_act_as(v_driver);
  v_result := public.end_shift(p_shift_id, p_ended_at);
  perform private.bus_act_end(v_claims);
  return v_result;
end;
$$;
