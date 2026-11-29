-- Alcohol check: a mistaken short "no" is cleared by answering again; a
-- detector reading above 0.00 mg/L fails and blocks (server#38, decided by
-- the user 2026-11-30).
--
-- 1. Short check (self-declaration): a passing shift-start run clears the
--    caller's earlier failed short runs of the last 24 hours that failed on
--    the "no alcohol" question only. They get confirmed_by/confirmed_at (so
--    start_shift no longer blocks) and cleared_by_record_id, the run that
--    cleared them, so Office shows "answered again" instead of a manager's
--    confirmation. Both records stay. The full legal check is unchanged:
--    another owner or editor confirms.
--    Only a later run clears an earlier one, and only when the later run
--    really asked the short question. start_shift is unchanged: it sees the
--    cleared record as confirmed (its comment "a new passing run does not
--    unblock" now holds for the full check only).
-- 2. Reading: expected at most 0 and blocks the start, for both kinds and
--    moments, also when the person answered "I have not drunk" or "no
--    alcohol detected". It stays optional: an unanswered reading passes
--    (submit_checklist makes this one exception to "an unanswered blocking
--    item fails"). The backfill applies the rule to existing alcohol checks
--    on purpose (the user's decision), also where an editor had changed the
--    reading's expectation; a help text an editor wrote is kept.

alter table public.checklist_record
  add column cleared_by_record_id uuid references public.checklist_record (id) on delete set null;

create index checklist_record_cleared_by_idx on public.checklist_record (cleared_by_record_id)
  where cleared_by_record_id is not null;

comment on column public.checklist_record.cleared_by_record_id is
  'Short alcohol check: the later passing run by the same person that cleared this failed one (answered again). confirmed_by is then that person.';

-- Existing alcohol checklists: the reading fails above 0.00 and blocks.
update public.checklist_item i
   set expected = '{"max": 0}',
       blocks_start = true,
       -- A help text an editor wrote is kept; the built-in one is replaced.
       help = case
         when i.help is not null
              and i.help <> '{"ja": "アルコール検知器がある場合だけ", "en": "Only if you have an alcohol detector"}'::jsonb
           then i.help
         else case c.template_kind
         when 'short' then '{"ja": "アルコール検知器がある場合だけ。0.00より大きいと乗務を開始できません", "en": "Only if you have an alcohol detector. Above 0.00, the shift cannot start"}'::jsonb
         else '{"ja": "0.00より大きいと乗務を開始できません", "en": "Above 0.00, the shift cannot start"}'::jsonb
       end end
  from public.checklist c
 where c.id = i.checklist_id
   and c.template = 'alcohol_check'
   and i.key = 'reading'
   and i.kind = 'number';

-- Items of each kind (latest: 20261201120000_alcohol_check_kinds.sql): the
-- reading now expects at most 0 and blocks.
create or replace function private.build_alcohol_check_items(
  p_operator_id uuid, p_checklist_id uuid, p_moment public.checklist_moment, p_kind text, p_hours integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.checklist_item i where i.checklist_id = p_checklist_id;

  if p_kind = 'short' then
    insert into public.checklist_item (operator_id, checklist_id, position, key, label, help, kind, required, expected, options, blocks_start, prefill) values
      (p_operator_id, p_checklist_id, 10, 'no_alcohol',
       case p_moment
         when 'shift_start' then private.alcohol_check_short_question(p_hours)
         else '{"ja": "乗務中にお酒を飲んでいません", "en": "I did not drink alcohol during this shift"}'::jsonb
       end,
       null, 'yes_no', true, 'true', null, true, null),
      (p_operator_id, p_checklist_id, 20, 'reading',
       '{"ja": "測定値（mg/L）", "en": "Reading (mg/L)"}',
       '{"ja": "アルコール検知器がある場合だけ。0.00より大きいと乗務を開始できません", "en": "Only if you have an alcohol detector. Above 0.00, the shift cannot start"}',
       'number', false, '{"max": 0}', null, true, null);
  else
    insert into public.checklist_item (operator_id, checklist_id, position, key, label, help, kind, required, expected, options, blocks_start, prefill) values
      (p_operator_id, p_checklist_id, 10, 'checked_by',
       '{"ja": "確認者", "en": "Checked by"}', null, 'text', true, null, null, false, null),
      (p_operator_id, p_checklist_id, 20, 'method',
       '{"ja": "確認方法", "en": "Method"}', null, 'choice', true, null,
       '[{"value": "face_to_face", "label": {"ja": "対面", "en": "Face to face"}},
         {"value": "video", "label": {"ja": "ビデオ通話", "en": "Video call"}},
         {"value": "phone", "label": {"ja": "電話", "en": "Phone"}}]', false, 'last_answer'),
      (p_operator_id, p_checklist_id, 30, 'detector',
       '{"ja": "使用したアルコール検知器", "en": "Alcohol detector used"}', null, 'text', true, null, null, false, 'last_answer'),
      (p_operator_id, p_checklist_id, 40, 'reading',
       '{"ja": "測定値（mg/L）", "en": "Reading (mg/L)"}',
       '{"ja": "0.00より大きいと乗務を開始できません", "en": "Above 0.00, the shift cannot start"}',
       'number', false, '{"max": 0}', null, true, null),
      (p_operator_id, p_checklist_id, 50, 'alcohol_detected',
       '{"ja": "酒気帯びの有無", "en": "Alcohol detected"}', null, 'yes_no', true, 'false', null, true, null),
      (p_operator_id, p_checklist_id, 60, 'instructions',
       '{"ja": "指示事項", "en": "Instructions given"}', null, 'text', false, null, null, false, null);
  end if;
end;
$$;

-- Records one run of a checklist by the caller (latest:
-- 20261130100000_shifts.sql; contract unchanged). Changes: an unanswered
-- alcohol check reading passes; a passing short alcohol check clears the
-- caller's earlier mistaken "no" (see above).
create or replace function public.submit_checklist(
  p_checklist_id uuid,
  p_vehicle_id uuid,
  p_answers jsonb,
  p_shift_id uuid default null,
  p_trip_instance_id uuid default null,
  p_device_id text default null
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
begin
  select * into v_list from public.checklist c where c.id = p_checklist_id;
  if v_uid is null or v_list.id is null or not private.is_staff(v_list.operator_id) then
    raise exception 'not allowed to run this checklist' using errcode = 'insufficient_privilege';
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

  insert into public.checklist_record (
    operator_id, checklist_id, checklist_name, template, moment, shift_id, vehicle_id, vehicle_name,
    trip_instance_id, user_id, user_name, device_id, answers, passed, blocking_failed, checked_at
  ) values (
    v_list.operator_id, v_list.id, v_list.name, v_list.template, v_list.moment, p_shift_id, p_vehicle_id, v_vehicle_name,
    p_trip_instance_id, v_uid, private.staff_display_name(v_uid), v_device, v_answers,
    cardinality(v_failed) = 0, v_blocking, clock_timestamp()
  )
  returning id, checked_at into v_id, v_checked_at;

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
