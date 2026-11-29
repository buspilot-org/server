-- Alcohol check: two kinds, chosen per operator (server#36).
--
-- - short: a self-declaration. One question, "I have not drunk alcohol in the
--   last {N} hours" (after work: "I did not drink alcohol during this
--   shift"), plus an optional detector reading. "No" blocks the shift start
--   like a detected reading does. It does NOT meet the legal duty of
--   operators that must appoint a safe driving manager (安全運転管理者:
--   道路交通法施行規則 第9条の10, a vehicle with 11+ seats or 5+ vehicles
--   per base): there the manager checks with a detector and keeps a record.
-- - full: the legal record from 20261130100000_shifts.sql. The app fills in
--   what it knows: driver, vehicle, date and time come from the record; the
--   method and the detector come from the driver's last alcohol check
--   (public.checklist_prefill). The driver enters the result, the reading
--   and who confirmed.
--
-- Settings: operator.alcohol_check_kind and operator.alcohol_check_hours,
-- changed only through public.create_alcohol_check_template, which also
-- rebuilds the operator's alcohol check checklists to match. Existing
-- operators keep the full record (the default).
--
-- Retention: both kinds are template 'alcohol_check', so their records are
-- kept exactly one year (private.purge_shift_log).

-- -----------------------------------------------------------------------------
-- Operator settings
-- -----------------------------------------------------------------------------

alter table public.operator
  add column alcohol_check_kind text not null default 'full'
    check (alcohol_check_kind in ('short', 'full')),
  add column alcohol_check_hours integer not null default 12
    check (alcohol_check_hours between 1 and 48);

comment on column public.operator.alcohol_check_kind is
  'Alcohol check the crew app shows: short (self-declaration; not enough for operators that must have a safe driving manager) or full (legal record). Set with create_alcohol_check_template.';
comment on column public.operator.alcohol_check_hours is
  'Short alcohol check: "I have not drunk alcohol in the last N hours". Set with create_alcohol_check_template.';

-- No column grant: the checklists must change with the setting.

-- -----------------------------------------------------------------------------
-- Checklists: kind of a template, prefilled items
-- -----------------------------------------------------------------------------

alter table public.checklist
  add column template_kind text check (template_kind in ('short', 'full'));

update public.checklist set template_kind = 'full' where template = 'alcohol_check';

alter table public.checklist
  add constraint checklist_template_kind_matches_template
    check ((template is not distinct from 'alcohol_check') = (template_kind is not null));

comment on column public.checklist.template_kind is
  'Alcohol check only: short (self-declaration) or full (legal record). Set by create_alcohol_check_template.';

-- What the app fills in before the person sees the item:
--   last_answer  the caller's last answer to the item with the same key (same
--                checklist; for a template, any checklist of that template).
alter table public.checklist_item
  add column prefill text check (prefill in ('last_answer'));

alter table public.checklist_item
  add constraint checklist_item_prefill_key_check check (prefill is null or key is not null);

-- Existing alcohol checks (all full) prefill the method and the detector.
update public.checklist_item i
   set prefill = 'last_answer'
  from public.checklist c
 where c.id = i.checklist_id
   and c.template = 'alcohol_check'
   and i.key in ('method', 'detector');

comment on column public.checklist_item.prefill is
  'last_answer: the app fills in the caller''s last answer to this key (public.checklist_prefill); the person can change it.';

-- The record keeps the kind, so Office can tell a self-declaration from a
-- legal record a year later.
alter table public.checklist_record
  add column template_kind text check (template_kind in ('short', 'full'));

update public.checklist_record set template_kind = 'full' where template = 'alcohol_check';

-- The kind comes from the answers themselves (the short check's question
-- key), not from the checklist row: if the kind changes while someone runs
-- the check, the record still says what was actually asked.
create function private.set_checklist_record_template_kind()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.template_kind := case
    when new.template is distinct from 'alcohol_check' then null
    when new.answers @> '[{"key": "no_alcohol"}]' then 'short'
    else 'full'
  end;
  return new;
end;
$$;

create trigger set_template_kind
  before insert on public.checklist_record
  for each row execute function private.set_checklist_record_template_kind();

-- -----------------------------------------------------------------------------
-- Items of each kind
-- -----------------------------------------------------------------------------

-- The short check's shift-start question.
create function private.alcohol_check_short_question(p_hours integer)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'ja', format('%s時間以内にお酒を飲んでいません', p_hours),
    'en', format('I have not drunk alcohol in the last %s hours', p_hours))
$$;

-- Replaces the items of one alcohol check checklist with those of a kind.
-- Records keep their own copies of the questions, so old records stay as
-- they were.
create function private.build_alcohol_check_items(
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
       '{"ja": "アルコール検知器がある場合だけ", "en": "Only if you have an alcohol detector"}',
       'number', false, null, null, false, null);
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
       '{"ja": "測定値（mg/L）", "en": "Reading (mg/L)"}', null, 'number', false, null, null, false, null),
      (p_operator_id, p_checklist_id, 50, 'alcohol_detected',
       '{"ja": "酒気帯びの有無", "en": "Alcohol detected"}', null, 'yes_no', true, 'false', null, true, null),
      (p_operator_id, p_checklist_id, 60, 'instructions',
       '{"ja": "指示事項", "en": "Instructions given"}', null, 'text', false, null, null, false, null);
  end if;
end;
$$;

-- The built-in names of each kind and moment.
create function private.alcohol_check_name(p_moment public.checklist_moment, p_kind text)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select case
    when p_kind = 'short' and p_moment = 'shift_start' then '{"ja": "乗務前の飲酒確認", "en": "Alcohol self-check before driving"}'::jsonb
    when p_kind = 'short' then '{"ja": "乗務後の飲酒確認", "en": "Alcohol self-check after driving"}'::jsonb
    when p_moment = 'shift_start' then '{"ja": "乗務前アルコールチェック", "en": "Alcohol check before driving"}'::jsonb
    else '{"ja": "乗務後アルコールチェック", "en": "Alcohol check after driving"}'::jsonb
  end
$$;

-- -----------------------------------------------------------------------------
-- create_alcohol_check_template with a kind
-- -----------------------------------------------------------------------------

drop function public.create_alcohol_check_template(uuid);

-- Creates or updates the built-in alcohol check (アルコールチェック) for an
-- operator: one shift-start and one shift-end checklist of the chosen kind.
--
-- p_operator_id  the operator
-- p_kind         'short' or 'full'; null keeps the operator's setting
-- p_hours        short kind: N in "not drunk in the last N hours" (1-48);
--                null keeps the operator's setting
--
-- Saves the kind and hours on the operator (the hours also while the kind is
-- full, for later), creates the moments that have no alcohol check checklist
-- yet, and rebuilds the items of existing ones whose kind changed (new item
-- IDs; their active flag, vehicles and order stay; a name still at a
-- built-in default follows the kind). For the short kind a change of hours
-- only rewords the shift-start question (same item IDs). Calling it again
-- with the same settings changes nothing. Owners and editors, or the service role
-- (onboarding).
-- Returns the IDs of the checklists created.
-- Errors: 42501 not allowed, 22023 unknown operator or invalid kind/hours.
create function public.create_alcohol_check_template(
  p_operator_id uuid,
  p_kind text default null,
  p_hours integer default null
)
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_operator public.operator;
  v_kind text;
  v_hours integer;
  v_moment public.checklist_moment;
  v_list public.checklist;
  v_id uuid;
  v_created uuid[] := '{}';
begin
  if (select auth.uid()) is not null and not private.can_edit(p_operator_id) then
    raise exception 'not allowed' using errcode = 'insufficient_privilege';
  end if;
  select * into v_operator from public.operator o where o.id = p_operator_id for update;
  if v_operator.id is null then
    raise exception 'unknown operator' using errcode = 'invalid_parameter_value';
  end if;
  if p_kind is not null and p_kind not in ('short', 'full') then
    raise exception 'kind must be short or full' using errcode = 'invalid_parameter_value';
  end if;
  if p_hours is not null and p_hours not between 1 and 48 then
    raise exception 'hours must be between 1 and 48' using errcode = 'invalid_parameter_value';
  end if;

  v_kind := coalesce(p_kind, v_operator.alcohol_check_kind);
  v_hours := coalesce(p_hours, v_operator.alcohol_check_hours);
  if v_kind is distinct from v_operator.alcohol_check_kind or v_hours is distinct from v_operator.alcohol_check_hours then
    update public.operator
       set alcohol_check_kind = v_kind, alcohol_check_hours = v_hours
     where id = p_operator_id;
  end if;

  foreach v_moment in array array['shift_start', 'shift_end']::public.checklist_moment[] loop
    select * into v_list from public.checklist c
     where c.operator_id = p_operator_id and c.template = 'alcohol_check' and c.moment = v_moment
     for update;

    if v_list.id is null then
      v_id := null;
      insert into public.checklist (operator_id, name, moment, template, template_kind, sort_order)
      values (p_operator_id, private.alcohol_check_name(v_moment, v_kind), v_moment, 'alcohol_check', v_kind, -100)
      on conflict (operator_id, template, moment) where template is not null do nothing
      returning id into v_id;
      if v_id is not null then
        perform private.build_alcohol_check_items(p_operator_id, v_id, v_moment, v_kind, v_hours);
        v_created := v_created || v_id;
      end if;
    elsif v_list.template_kind is distinct from v_kind then
      update public.checklist
         set template_kind = v_kind,
             name = case
               when name in (private.alcohol_check_name(v_moment, 'short'), private.alcohol_check_name(v_moment, 'full'))
                 then private.alcohol_check_name(v_moment, v_kind)
               else name
             end
       where id = v_list.id;
      perform private.build_alcohol_check_items(p_operator_id, v_list.id, v_moment, v_kind, v_hours);
    elsif v_kind = 'short' and v_moment = 'shift_start' then
      -- Only the short shift-start question shows the hours: change its
      -- words, keep the item IDs (a driver may have the check open).
      update public.checklist_item i
         set label = private.alcohol_check_short_question(v_hours)
       where i.checklist_id = v_list.id and i.key = 'no_alcohol'
         and i.label is distinct from private.alcohol_check_short_question(v_hours);
    end if;
    v_list := null;
  end loop;
  return v_created;
end;
$$;

comment on function public.create_alcohol_check_template(uuid, text, integer) is
  'Sets the operator''s alcohol check (short self-declaration or full legal record, hours) and creates or rebuilds its shift-start and shift-end checklists.';

-- -----------------------------------------------------------------------------
-- Prefill
-- -----------------------------------------------------------------------------

-- What the app fills in on a checklist for the caller: the items with
-- prefill 'last_answer' get the caller's last non-empty answer to the same
-- key within a year (same checklist, or for a template any checklist of that
-- template, so the after-work check takes the method from the morning).
-- A choice answer no longer among the options is left out.
--
-- Who: staff of the operator.
-- Returns {"<item id>": value, …} (items with nothing to fill are left out).
-- Errors: 42501 not allowed.
create function public.checklist_prefill(p_checklist_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_list public.checklist;
  v_item public.checklist_item;
  v_value jsonb;
  v_result jsonb := '{}';
begin
  select * into v_list from public.checklist c where c.id = p_checklist_id;
  if v_uid is null or v_list.id is null or not private.is_staff(v_list.operator_id) then
    raise exception 'not allowed to run this checklist' using errcode = 'insufficient_privilege';
  end if;

  for v_item in
    select * from public.checklist_item i
     where i.checklist_id = p_checklist_id and i.prefill = 'last_answer'
     order by i.position, i.id
  loop
    select a -> 'value' into v_value
      from public.checklist_record r
      cross join lateral jsonb_array_elements(r.answers) a
     where r.operator_id = v_list.operator_id
       and r.user_id = v_uid
       and (r.checklist_id = p_checklist_id or (v_list.template is not null and r.template = v_list.template))
       and r.checked_at > now() - interval '1 year'
       and a ->> 'key' = v_item.key
       and a ->> 'kind' = v_item.kind::text
       and coalesce(a -> 'value', 'null'::jsonb) <> 'null'::jsonb
     order by r.checked_at desc, r.created_at desc
     limit 1;
    if v_value is not null and (
      v_item.kind <> 'choice'
      or exists (select 1 from jsonb_array_elements(v_item.options) o where o -> 'value' = v_value)
    ) then
      v_result := v_result || jsonb_build_object(v_item.id::text, v_value);
    end if;
    v_value := null;
  end loop;
  return v_result;
end;
$$;

comment on function public.checklist_prefill(uuid) is
  'Answers the app fills in for the caller (items with prefill last_answer): {"<item id>": value}.';

-- -----------------------------------------------------------------------------
-- Function privileges
-- -----------------------------------------------------------------------------

revoke execute on function
  public.create_alcohol_check_template(uuid, text, integer),
  public.checklist_prefill(uuid)
  from public, anon;
grant execute on function
  public.create_alcohol_check_template(uuid, text, integer),
  public.checklist_prefill(uuid)
  to authenticated, service_role;

revoke execute on function
  private.set_checklist_record_template_kind(),
  private.build_alcohol_check_items(uuid, uuid, public.checklist_moment, text, integer),
  private.alcohol_check_name(public.checklist_moment, text),
  private.alcohol_check_short_question(integer)
  from public, anon, authenticated;
