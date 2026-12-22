-- Ending a shift without signal (server#348, buspilot-org/vehicle-app#189).
-- Crew queues the end-of-shift checklist and the end on the phone and sends
-- them when signal returns:
-- - end_shift takes the time the driver ended (p_ended_at), kept between
--   the shift's start and now;
-- - submit_checklist takes an ID made on the phone (p_client_id): sent
--   again, it returns the first run's result and writes nothing; and the
--   time of the check (p_checked_at), kept within the last day;
-- - the bus screen wrappers pass both on.
-- The engine routes late positions of a shift that just ended by their fix
-- time (engine/src/core/shifts.ts).

alter table public.checklist_record add column client_id uuid unique;

comment on column public.checklist_record.client_id is
  'ID the app made for this run (server#348): a run sent again with it is not recorded twice.';

-- The result submit_checklist returns, for a run already recorded. Another
-- person's ID: refused (IDs are random; this is a bug or a guess).
create function private.checklist_record_result(p_record public.checklist_record, p_uid uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_record.user_id is distinct from p_uid then
    raise exception 'checklist run ID already used' using errcode = 'unique_violation';
  end if;
  return jsonb_build_object(
    'id', p_record.id,
    'passed', p_record.passed,
    'blocking_failed', p_record.blocking_failed,
    'failed_items', coalesce((
      select jsonb_agg(a -> 'item_id' order by o)
        from jsonb_array_elements(p_record.answers) with ordinality as x(a, o)
       where a -> 'ok' = 'false'::jsonb
    ), '[]'::jsonb)
  );
end;
$$;

revoke execute on function private.checklist_record_result(public.checklist_record, uuid) from public;

-- -----------------------------------------------------------------------------
-- end_shift (latest: 20261130100000_shifts.sql) with the end time.
-- -----------------------------------------------------------------------------

drop function public.end_shift(uuid);

-- Ends a shift by hand ("End shift"). The driver on the crew, owners and
-- editors end the whole shift (ended_how = by_hand); the phone stops
-- tracking. An assistant leaves the shift instead (their crew row gets
-- left_at); the shift stays open. Idempotent: an ended shift is returned as
-- it is, except that the driver's earlier p_ended_at replaces an
-- automatic end (the engine ended it for lack of positions while the
-- phone had no signal). p_ended_at: when the driver ended it on the phone
-- (sent later without signal); kept between the shift's start and now;
-- null: now.
-- Returns {"status": "ended" | "left" | "already_ended", "shift": {…}}.
create function public.end_shift(p_shift_id uuid, p_ended_at timestamptz default null)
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
    -- The engine ended it for lack of positions (no signal) before the
    -- driver's end reached us: the driver's earlier time counts.
    if v_shift.ended_how = 'automatic' and p_ended_at is not null and v_end < v_shift.ended_at
       and (v_role = 'driver' or private.can_edit(v_shift.operator_id)) then
      update public.shift
         set ended_at = v_end, ended_how = 'by_hand', ended_by = v_uid
       where id = p_shift_id;
      update public.shift_crew set left_at = greatest(joined_at, v_end)
       where shift_id = p_shift_id and left_at = v_shift.ended_at;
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

comment on function public.end_shift(uuid, timestamptz) is
  'Ends a shift by hand (driver, owners, editors) or leaves it (assistant), at p_ended_at (between start and now) or now. Returns status ended | left | already_ended.';

revoke execute on function public.end_shift(uuid, timestamptz) from public, anon;
grant execute on function public.end_shift(uuid, timestamptz) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- submit_checklist (latest: 20261202100000_alcohol_reanswer_reading.sql)
-- with the run ID and the time of the check.
-- -----------------------------------------------------------------------------

drop function public.submit_checklist(uuid, uuid, jsonb, uuid, uuid, text);

-- Records one run of a checklist by the caller. p_client_id: the app's ID
-- for this run; sent again, the first result comes back and nothing is
-- written. p_checked_at: when the check was made (a run sent later without
-- signal); kept within the last day, never in the future; null: now;
-- ignored for shift-start runs. The same ID with another checklist or
-- shift is refused (unique_violation), as is another person's.
create function public.submit_checklist(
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
  v_at timestamptz := least(clock_timestamp(), greatest(coalesce(p_checked_at, clock_timestamp()), clock_timestamp() - interval '24 hours'));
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

comment on function public.submit_checklist(uuid, uuid, jsonb, uuid, uuid, text, uuid, timestamptz) is
  'Records one checklist run; a run sent again with the same p_client_id is not recorded twice. Returns id, passed, blocking_failed, failed_items.';

revoke execute on function public.submit_checklist(uuid, uuid, jsonb, uuid, uuid, text, uuid, timestamptz) from public, anon;
grant execute on function public.submit_checklist(uuid, uuid, jsonb, uuid, uuid, text, uuid, timestamptz) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Bus screens (latest: 20270126100000_bus_screen.sql): the same parameters.
-- -----------------------------------------------------------------------------

drop function public.bus_submit_checklist(uuid, uuid, jsonb, uuid, uuid);

-- submit_checklist for the picked driver (before the shift) or the open
-- shift's driver, on this bus, with the screen's device.
create function public.bus_submit_checklist(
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
    if p_user_id is distinct from private.bus_shift_driver(v_screen, p_shift_id) then
      raise exception 'not the driver of this shift' using errcode = 'insufficient_privilege';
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

revoke execute on function public.bus_submit_checklist(uuid, uuid, jsonb, uuid, uuid, uuid, timestamptz) from public, anon;
grant execute on function public.bus_submit_checklist(uuid, uuid, jsonb, uuid, uuid, uuid, timestamptz) to authenticated;

drop function public.bus_end_shift(uuid);

-- end_shift for the open shift of this bus, as its driver (bus_shift_driver),
-- at p_ended_at (see end_shift).
create function public.bus_end_shift(p_shift_id uuid, p_ended_at timestamptz default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_screen public.bus_screen := private.my_bus_screen();
  v_driver uuid := private.bus_shift_driver(v_screen, p_shift_id);
  v_claims text;
  v_result jsonb;
begin
  v_claims := private.bus_act_as(v_driver);
  v_result := public.end_shift(p_shift_id, p_ended_at);
  perform private.bus_act_end(v_claims);
  return v_result;
end;
$$;

revoke execute on function public.bus_end_shift(uuid, timestamptz) from public, anon;
grant execute on function public.bus_end_shift(uuid, timestamptz) to authenticated;
