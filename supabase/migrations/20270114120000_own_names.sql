-- Each person sets their own name (server#202). Operators no longer give
-- names to their staff.
--
-- * A person is identified by their user ID, which never changes; the name
--   is a convenience for reading lists. Operators match people by ID (Office
--   shows a short ID, the shift log export the full one).
-- * list_staff shows the person's own name (staff_profile) once they have
--   used the operator (seen_at), as before; never a name the operator gave.
--   Before that it shows no name: adding an address still shows neither
--   whether it has an account nor the name the person uses elsewhere.
-- * set_staff_display_name sets only one's own name. Owners can no longer
--   name others (42501).
-- * staff_role.display_name stays, as a suggestion only: the name the owner
--   typed when inviting (invite-staff), and the names operators gave so far.
--   The person's apps offer it to prefill their own name when they have
--   none. list_staff never returns it; the operator's owners and editors can
--   still read the row (names their operator typed itself). Not dropped yet, so app versions in
--   use keep working.
-- * Copies of the name in records (checklist_record.user_name) are
--   unchanged: they already hold the person's own name at the time of the
--   check, and stay when the person renames or leaves.
-- * list_staff keeps its columns, so Office versions in use keep working:
--   can_rename is now true only for oneself (owners) and null for everyone
--   else, so Office versions in use show neither a rename button nor the
--   "they set this name themselves" note for others.

comment on column public.staff_role.display_name is
  'Suggested name only (server#202): what the owner typed when inviting this person, or a name the operator gave before server#202. The person''s apps offer it to prefill their own name (staff_profile) when they have none. list_staff never returns it.';

comment on column public.staff_role.seen_at is
  'When the person first used this operator (opened it in Office, joined a shift or ran a checklist). Until then list_staff shows no name for them.';

-- -----------------------------------------------------------------------------
-- set_staff_display_name: one's own name only
-- -----------------------------------------------------------------------------

-- Sets (or with null / blank, clears) one's own name, shown at every operator
-- one has used. p_operator_id is ignored (kept for apps in use). Naming
-- someone else is refused.
-- Returns the stored name.
-- Errors: 42501 not allowed; 22023 name too long or with control characters.
create or replace function public.set_staff_display_name(p_user_id uuid, p_display_name text, p_operator_id uuid default null)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_name text := private.clean_display_name(p_display_name);
begin
  if v_uid is null or p_user_id is null or p_user_id <> v_uid then
    raise exception 'only the person sets their name' using errcode = 'insufficient_privilege';
  end if;
  if v_name is not null and not private.is_display_name(v_name) then
    raise exception 'display name must be 1-60 characters without control characters'
      using errcode = 'invalid_parameter_value';
  end if;

  perform private.lock_staff_person(p_user_id);
  if not exists (select 1 from public.staff_role sr where sr.user_id = p_user_id) then
    raise exception 'staff member not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if v_name is null then
    delete from public.staff_profile where user_id = p_user_id;
  else
    insert into public.staff_profile (user_id, display_name, updated_at)
    values (p_user_id, v_name, now())
    on conflict (user_id) do update
      set display_name = excluded.display_name, updated_at = excluded.updated_at;
  end if;
  return v_name;
end;
$$;

comment on function public.set_staff_display_name(uuid, text, uuid) is
  'Sets or clears (null/blank) one''s own name (server#202). Only for oneself; p_operator_id is ignored. Returns the stored name.';

-- -----------------------------------------------------------------------------
-- list_staff: own names only
-- -----------------------------------------------------------------------------

-- The staff of an operator.
-- - Owners: everyone, with email and whether they have used this operator
--   yet (signed_in, from seen_at).
-- - Editors: everyone, names only (their own email too).
-- - Drivers: only themselves.
-- display_name: the person's own name once they have used this operator
-- (always for oneself); otherwise null.
-- can_rename: true for an owner's own row, else null; kept for Office versions
-- in use.
-- Not staff of the operator: 42501.
create or replace function public.list_staff(p_operator_id uuid)
returns table (
  user_id uuid,
  role public.staff_role_kind,
  display_name text,
  email text,
  is_me boolean,
  signed_in boolean,
  can_rename boolean,
  added_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_role public.staff_role_kind;
begin
  select sr.role into v_role
    from public.staff_role sr
   where sr.operator_id = p_operator_id
     and sr.user_id = v_uid;
  if v_role is null then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;

  return query
  with rows as (
    select sr.user_id,
           sr.role,
           sr.created_at,
           u.email::text as email,
           sr.user_id = v_uid as me,
           sr.seen_at is not null as active_here,
           sp.display_name as own_name
      from public.staff_role sr
      join auth.users u on u.id = sr.user_id
      left join public.staff_profile sp on sp.user_id = sr.user_id
     where sr.operator_id = p_operator_id
       and (v_role in ('owner', 'editor') or sr.user_id = v_uid)
  ), shown as (
    select r.*,
           case when r.me or r.active_here then r.own_name end as name
      from rows r
  )
  select s.user_id,
         s.role,
         s.name,
         case when v_role = 'owner' or s.me then s.email end,
         s.me,
         case when v_role = 'owner' then s.active_here end,
         case when v_role = 'owner' and s.me then true end,
         s.created_at
    from shown s
   order by array_position(array['owner', 'editor', 'driver']::public.staff_role_kind[], s.role),
            s.name nulls last,
            s.created_at,
            s.user_id;
end;
$$;

comment on function public.list_staff(uuid) is
  'Staff of an operator (server#202): owners get everyone with email and signed_in; editors everyone without other people''s emails; drivers only themselves. display_name is the person''s own name once they have used the operator.';

-- -----------------------------------------------------------------------------
-- add_staff_by_email: the name typed when inviting is a suggestion
-- -----------------------------------------------------------------------------

comment on function public.add_staff_by_email(uuid, text, public.staff_role_kind, uuid, text, boolean) is
  'Service role only (invite-staff Edge Function): adds the account with this email as staff if p_invited_by owns the operator, with p_display_name as a suggested name (server#202). Returns added, already_staff or no_account.';
