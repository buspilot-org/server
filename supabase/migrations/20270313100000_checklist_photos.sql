-- Photos in checklist answers, the chosen option's label in the saved answer,
-- and saving a checklist in one step (server#32, decided on 2026-12-25).
--
-- Photos: Crew makes an ID per photo and sends the check first, with the IDs
-- as the answer to the photo item. The files follow on their own, so a weak
-- connection never holds up a check. They go to a private bucket as
-- <photo ID>.jpg, which only the person who did the check can add, once and
-- within 7 days after the check arrived. Owners, editors and that person read them through
-- short-lived links; Buspilot support does not. A photo is kept 90 days (less
-- if its record goes earlier), in the alcohol check as long as its record
-- (1 year).
--
-- Files can only be deleted through the Storage API. So the database deletes
-- the photo's row, and the Edge Function delete-checklist-photos, called once
-- a day by the engine, deletes every file that has no row. That also covers
-- records and operators that go by cascade, without a queue.

-- -----------------------------------------------------------------------------
-- Photos
-- -----------------------------------------------------------------------------

create table private.checklist_photo (
  -- Made on the phone.
  id uuid primary key,
  operator_id uuid not null references public.operator (id) on delete cascade,
  record_id uuid not null references public.checklist_record (id) on delete cascade,
  -- A copy: the checklist may change.
  item_id uuid not null,
  created_at timestamptz not null default now()
);

create index checklist_photo_record_id_idx on private.checklist_photo (record_id);
create index checklist_photo_operator_id_idx on private.checklist_photo (operator_id);

comment on table private.checklist_photo is
  'Photos announced by a checklist record (server#32). The file is <id>.jpg in the bucket checklist-photos; without a row here it is deleted.';

alter table private.checklist_photo enable row level security;
revoke all on private.checklist_photo from public, anon, authenticated;

-- At most 3 different UUIDs, as Crew sends them.
create function private.are_photo_ids(p_value jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case when jsonb_typeof(p_value) = 'array' then
    jsonb_array_length(p_value) <= 3
    and not exists (
      select 1 from jsonb_array_elements(p_value) e
       where jsonb_typeof(e) <> 'string'
          or (e #>> '{}') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    )
    and (select count(distinct e) from jsonb_array_elements(p_value) e) = jsonb_array_length(p_value)
  else false end
$$;

-- p_value without the IDs that are taken: by a photo, by a file that still
-- waits to be deleted (whoever got its ID would get to read it), or earlier
-- in the same check (p_answers). Crew makes new IDs for every run, so this
-- leaves out nothing of its own; a check is not refused over it.
create function private.free_photo_ids(p_value jsonb, p_answers jsonb)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(e.val order by e.ord), '[]'::jsonb)
    from jsonb_array_elements(p_value) with ordinality e(val, ord)
   where not exists (select 1 from private.checklist_photo p where p.id = (e.val #>> '{}')::uuid)
     and not exists (select 1 from storage.objects o
                      where o.bucket_id = 'checklist-photos' and o.name = (e.val #>> '{}') || '.jpg')
     and not exists (select 1 from jsonb_array_elements(p_answers) a where a ->> 'kind' = 'photo' and a -> 'value' @> e.val)
$$;

-- How long after the check arrived a photo is still taken, like queued checks.
create function private.checklist_photo_send_window()
returns interval
language sql
immutable
set search_path = ''
as $$ select interval '7 days' $$;

-- The photo ID in a file name; null for any other name.
create function private.checklist_photo_id(p_name text)
returns uuid
language sql
immutable
set search_path = ''
as $$
  select case when p_name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$'
    then left(p_name, 36)::uuid end
$$;

-- The caller did the check, or is the bus screen it was answered on, and is
-- still staff.
create function private.may_send_checklist_photo(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from private.checklist_photo p
      join public.checklist_record r on r.id = p.record_id
     where p.id = private.checklist_photo_id(p_name)
       and p.created_at > now() - private.checklist_photo_send_window()
       and (r.user_id = (select auth.uid())
            or exists (select 1 from public.bus_screen s
                        where s.user_id = (select auth.uid()) and s.operator_id = r.operator_id and s.device_id = r.device_id))
       and exists (select 1 from public.staff_role sr
                    where sr.operator_id = r.operator_id and sr.user_id = (select auth.uid()))
  )
$$;

-- Owners, editors and the person who did the check. Read from staff_role
-- itself, not private.can_edit: that one lets Buspilot support in.
create function private.may_see_checklist_photos(p_record_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.checklist_record r
      join public.staff_role sr on sr.operator_id = r.operator_id and sr.user_id = (select auth.uid())
     where r.id = p_record_id
       and (sr.role in ('owner', 'editor') or r.user_id = sr.user_id)
  )
$$;

create function private.may_see_checklist_photo_file(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select private.may_see_checklist_photos(p.record_id)
      from private.checklist_photo p
     where p.id = private.checklist_photo_id(p_name)
  ), false)
$$;

revoke execute on function
  private.are_photo_ids(jsonb),
  private.free_photo_ids(jsonb, jsonb),
  private.checklist_photo_send_window(),
  private.checklist_photo_id(text),
  private.may_send_checklist_photo(text),
  private.may_see_checklist_photos(uuid),
  private.may_see_checklist_photo_file(text)
from public, anon, authenticated;
-- The policies below run as the caller.
grant execute on function
  private.may_send_checklist_photo(text),
  private.may_see_checklist_photo_file(text)
to authenticated;

-- Private: files are read only through signed links or with a session. Crew
-- shrinks photos to 1600 px (about 200 to 400 KB).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('checklist-photos', 'checklist-photos', false, 1024 * 1024, array['image/jpeg'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- No update and no delete policy: a photo is added once and never replaced.
create policy "staff add photos of their checks" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'checklist-photos' and private.may_send_checklist_photo(name));

create policy "editors and the person read checklist photos" on storage.objects
  for select to authenticated
  using (bucket_id = 'checklist-photos' and private.may_see_checklist_photo_file(name));

-- The photos of one record, for Office and the person. The record's answer
-- lists the IDs for good; an ID that is missing here was deleted after its
-- time. state: here; waiting (not sent yet); missing (did not come in time).
-- Errors: 42501 not allowed (also Buspilot support, and no such record).
create function public.checklist_photos(p_record_id uuid)
returns table (photo_id uuid, item_id uuid, path text, state text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.may_see_checklist_photos(p_record_id) then
    raise exception 'not allowed to see these photos' using errcode = 'insufficient_privilege';
  end if;
  return query
    select p.id, p.item_id, p.id::text || '.jpg',
           case when o.id is not null then 'here'
                when p.created_at > now() - private.checklist_photo_send_window() then 'waiting'
                else 'missing' end
      from private.checklist_photo p
      left join storage.objects o on o.bucket_id = 'checklist-photos' and o.name = p.id::text || '.jpg'
     where p.record_id = p_record_id;
end;
$$;

comment on function public.checklist_photos(uuid) is
  'The photos of a checklist record and whether their files are here (server#32). Owners, editors and the person who did the check.';

-- The files to delete: those without a row. Only for the Edge Function.
create function public.checklist_photos_to_delete(p_limit integer default 100)
returns setof text
language sql
stable
security definer
set search_path = ''
as $$
  select o.name from storage.objects o
   where o.bucket_id = 'checklist-photos'
     and not exists (select 1 from private.checklist_photo p where p.id = private.checklist_photo_id(o.name))
   order by o.created_at
   limit least(greatest(coalesce(p_limit, 100), 1), 1000)
$$;

comment on function public.checklist_photos_to_delete(integer) is
  'Files in checklist-photos whose photo is gone (server#32). Service role only: the Edge Function delete-checklist-photos.';

revoke execute on function public.checklist_photos(uuid), public.checklist_photos_to_delete(integer) from public, anon, authenticated;
grant execute on function public.checklist_photos(uuid) to authenticated;
grant execute on function public.checklist_photos_to_delete(integer) to service_role;

-- 90 days; the alcohol check's photos stay as long as its record.
create function private.purge_checklist_photos()
returns void
language sql
security definer
set search_path = ''
as $$
  delete from private.checklist_photo p
   using public.checklist_record r
   where r.id = p.record_id
     and r.template is distinct from 'alcohol_check'
     and r.checked_at < now() - interval '90 days'
$$;

revoke execute on function private.purge_checklist_photos() from public, anon, authenticated;

select cron.schedule('buspilot-purge-checklist-photos', '32 18 * * *', 'select private.purge_checklist_photos()');

comment on column public.checklist_record.answers is
  '[{"item_id", "key", "label", "kind", "value", "ok"}, …] in item order. choice: also "value_label", the option''s label at the time. photo: "value" is the list of photo IDs, [] for none.';

-- -----------------------------------------------------------------------------
-- submit_checklist
-- -----------------------------------------------------------------------------

-- As in 20270306130000_attach_start_check.sql, plus the photos and the label
-- of a chosen option.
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
  v_label jsonb;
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

  -- Sent again (the reply was lost): the first run's result, no new record.
  if p_client_id is not null then
    select * into v_known from public.checklist_record r where r.client_id = p_client_id;
    if v_known.id is not null then
      return private.checklist_run_again(v_known, p_checklist_id, p_vehicle_id, p_shift_id, v_uid);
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
    v_label := null;
    v_value := p_answers -> v_item.id::text;
    -- null and blank text count as not answered.
    if v_value = 'null'::jsonb or (jsonb_typeof(v_value) = 'string' and btrim(v_value #>> '{}') = '') then
      v_value := null;
    end if;
    if v_item.kind = 'photo' then
      -- The IDs of the photos, which follow on their own; none: []. Never
      -- refused for a missing photo, also when the item is required.
      v_value := coalesce(v_value, '[]'::jsonb);
      if not private.are_photo_ids(v_value) then
        raise exception 'invalid answer for item %', v_item.id using errcode = 'invalid_parameter_value';
      end if;
      v_value := private.free_photo_ids(v_value, v_answers);
      v_ok := true;
    elsif v_value is null then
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
      if v_item.kind = 'choice' then
        select o -> 'label' into v_label from jsonb_array_elements(v_item.options) o where o -> 'value' = v_value limit 1;
      end if;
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
    ) || case when v_label is null then '{}'::jsonb else jsonb_build_object('value_label', v_label) end);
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
    return private.checklist_run_again(v_known, p_checklist_id, p_vehicle_id, p_shift_id, v_uid);
  end;

  insert into private.checklist_photo (id, operator_id, record_id, item_id)
  select p.id::uuid, v_list.operator_id, v_id, (a ->> 'item_id')::uuid
    from jsonb_array_elements(v_answers) a
    cross join lateral jsonb_array_elements_text(a -> 'value') p(id)
   where a ->> 'kind' = 'photo'
  -- Taken by another check at this very moment.
  on conflict (id) do nothing;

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

-- Records from before: the labels as the checklists have them now, which is
-- what Office showed for them until today. A record from before the limit on
-- long answers may be over it: not checked here.
alter table public.checklist_record disable trigger checklist_record_answers_size;
update public.checklist_record r
   set answers = (
     select jsonb_agg(
              case when l.label is null then a.val else a.val || jsonb_build_object('value_label', l.label) end
              order by a.ord)
       from jsonb_array_elements(r.answers) with ordinality a(val, ord)
       left join lateral (
         select o -> 'label' as label
           from public.checklist_item i
           cross join lateral jsonb_array_elements(i.options) o
          where a.val ->> 'kind' = 'choice'
            and i.checklist_id = r.checklist_id
            and i.kind = 'choice'
            and (i.id::text = a.val ->> 'item_id' or i.key = a.val ->> 'key')
            and o -> 'value' = a.val -> 'value'
          order by (i.id::text = a.val ->> 'item_id') desc
          limit 1
       ) l on true)
 where r.answers @> '[{"kind": "choice"}]';
alter table public.checklist_record enable trigger checklist_record_answers_size;

-- -----------------------------------------------------------------------------
-- save_checklist
-- -----------------------------------------------------------------------------

-- Saves a checklist with its questions and vehicles, all or nothing, so
-- nobody loads a half-changed list and two editors cannot overwrite each
-- other. Runs as the caller: row-level security and support's change log
-- apply as for single writes.
--   p_id          made by the caller, also for a new checklist. The same save
--                 sent again after a lost reply changes nothing and answers as
--                 if it were the first.
--   p_updated_at  what the caller loaded; null for a new checklist.
--   p_items       in order: [{"id", "key", "label", "help", "kind",
--                 "required", "expected", "options", "blocks_start"}, …].
--                 Questions not listed are deleted; "prefill" stays.
--   p_vehicle_ids none = all vehicles.
-- A template's moment stays. Returns {"id", "updated_at"}. A question written
-- on its own (without this function) does not count as a change of the list.
-- Errors: 42501 not allowed; 22023 invalid; BP409 changed or deleted meanwhile,
-- or a new checklist whose ID exists.
create function public.save_checklist(
  p_operator_id uuid,
  p_id uuid,
  p_updated_at timestamptz,
  p_name jsonb,
  p_moment public.checklist_moment,
  p_active boolean,
  p_items jsonb,
  p_vehicle_ids uuid[] default '{}'
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_updated_at timestamptz;
  v_vehicles uuid[] := coalesce(p_vehicle_ids, '{}');
  v_ids uuid[];
  v_new boolean := false;
  v_written integer;
begin
  if not coalesce(private.can_edit(p_operator_id), false) then
    raise exception 'only owners and editors change checklists' using errcode = 'insufficient_privilege';
  end if;
  if p_id is null or p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'a checklist needs an ID and its questions' using errcode = 'invalid_parameter_value';
  end if;
  select coalesce(array_agg((i ->> 'id')::uuid), '{}') into v_ids from jsonb_array_elements(p_items) i;
  if array_position(v_ids, null) is not null then
    raise exception 'every question needs an ID' using errcode = 'invalid_parameter_value';
  end if;
  if (select count(*) <> count(distinct i ->> 'id') or count(i ->> 'key') <> count(distinct i ->> 'key')
        from jsonb_array_elements(p_items) i) then
    raise exception 'two questions have the same ID or key' using errcode = 'invalid_parameter_value';
  end if;

  if p_updated_at is null then
    insert into public.checklist (id, operator_id, name, moment, active)
    values (p_id, p_operator_id, p_name, p_moment, coalesce(p_active, true))
    on conflict (id) do nothing;
    v_new := found;
  end if;
  update public.checklist c
     set name = p_name,
         moment = case when c.template is null then p_moment else c.moment end,
         active = coalesce(p_active, true)
   where c.id = p_id and c.operator_id = p_operator_id
     and (v_new or c.updated_at = p_updated_at)
  returning c.updated_at into v_updated_at;
  if v_updated_at is null then
    -- Not a conflict when everything is as asked: this save sent again.
    select c.updated_at into v_updated_at from public.checklist c
     where c.id = p_id and c.operator_id = p_operator_id and c.name = p_name
       and (c.template is not null or c.moment = p_moment) and c.active = coalesce(p_active, true)
       and (select coalesce(jsonb_agg(jsonb_build_array(i.id, i.key, i.label, i.help, i.kind, i.required, i.expected, i.options, i.blocks_start)
                                      order by i.position, i.id), '[]')
              from public.checklist_item i where i.checklist_id = p_id)
         = (select coalesce(jsonb_agg(jsonb_build_array((i.val ->> 'id')::uuid, i.val ->> 'key', i.val -> 'label', i.val -> 'help',
                                                        i.val ->> 'kind', coalesce((i.val ->> 'required')::boolean, true), i.val -> 'expected',
                                                        i.val -> 'options', coalesce((i.val ->> 'blocks_start')::boolean, false))
                                      order by i.ord), '[]')
              from jsonb_array_elements(p_items) with ordinality i(val, ord))
       and (select coalesce(array_agg(cv.vehicle_id order by cv.vehicle_id), '{}') from public.checklist_vehicle cv where cv.checklist_id = p_id)
         = (select coalesce(array_agg(distinct x order by x), '{}') from unnest(v_vehicles) x);
    if v_updated_at is null then
      raise exception 'the checklist was changed meanwhile' using errcode = 'BP409';
    end if;
    return jsonb_build_object('id', p_id, 'updated_at', v_updated_at);
  end if;

  delete from public.checklist_item i where i.checklist_id = p_id and i.id <> all (v_ids);
  -- Keys are unique in a checklist, checked row by row: two that swap theirs
  -- would collide.
  update public.checklist_item i set key = null
    from jsonb_array_elements(p_items) n
   where i.checklist_id = p_id and i.id = (n ->> 'id')::uuid and i.key is distinct from n ->> 'key' and i.key is not null;
  insert into public.checklist_item as ci
         (id, operator_id, checklist_id, position, key, label, help, kind, required, expected, options, blocks_start)
  select (i.val ->> 'id')::uuid, p_operator_id, p_id, (i.ord * 10)::integer, i.val ->> 'key', i.val -> 'label',
         nullif(i.val -> 'help', 'null'::jsonb), (i.val ->> 'kind')::public.checklist_item_kind,
         coalesce((i.val ->> 'required')::boolean, true), nullif(i.val -> 'expected', 'null'::jsonb),
         nullif(i.val -> 'options', 'null'::jsonb), coalesce((i.val ->> 'blocks_start')::boolean, false)
    from jsonb_array_elements(p_items) with ordinality i(val, ord)
  on conflict (id) do update
     set position = excluded.position, key = excluded.key, label = excluded.label, help = excluded.help,
         kind = excluded.kind, required = excluded.required, expected = excluded.expected,
         options = excluded.options, blocks_start = excluded.blocks_start
   where ci.checklist_id = p_id;
  get diagnostics v_written = row_count;
  if v_written <> cardinality(v_ids) then
    raise exception 'a question belongs to another checklist' using errcode = 'invalid_parameter_value';
  end if;

  delete from public.checklist_vehicle cv where cv.checklist_id = p_id and cv.vehicle_id <> all (v_vehicles);
  insert into public.checklist_vehicle (operator_id, checklist_id, vehicle_id)
  select distinct p_operator_id, p_id, x from unnest(v_vehicles) x
  on conflict do nothing;

  return jsonb_build_object('id', p_id, 'updated_at', v_updated_at);
end;
$$;

comment on function public.save_checklist(uuid, uuid, timestamptz, jsonb, public.checklist_moment, boolean, jsonb, uuid[]) is
  'Saves a checklist with its questions and vehicles in one step (server#32). Owners and editors. BP409: changed or deleted by someone else meanwhile.';

revoke execute on function public.save_checklist(uuid, uuid, timestamptz, jsonb, public.checklist_moment, boolean, jsonb, uuid[]) from public, anon;
grant execute on function public.save_checklist(uuid, uuid, timestamptz, jsonb, public.checklist_moment, boolean, jsonb, uuid[]) to authenticated;
