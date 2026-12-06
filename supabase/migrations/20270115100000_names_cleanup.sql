-- Drop what server#202 kept for app versions in use, and old names
-- (server#207). All data is test data so far; Office redeploys on merge, and
-- the vehicle app calls set_staff_display_name with two arguments only.
--
-- * list_staff: no can_rename column (it was true only on an owner's own
--   row). Only oneself sets a name, so every caller may edit their own row.
-- * set_staff_display_name(p_user_id, p_display_name): the ignored
--   p_operator_id is gone.
-- * staff_role.display_name: cleared for people who have used the operator
--   (seen_at). For them it was a name an operator gave before server#202, or
--   an invitation suggestion that has done its job. Suggestions for people
--   who have not signed in yet stay.

-- -----------------------------------------------------------------------------
-- set_staff_display_name: two arguments
-- -----------------------------------------------------------------------------

drop function public.set_staff_display_name(uuid, text, uuid);

-- Sets (or with null / blank, clears) one's own name, shown at every operator
-- one has used. Naming someone else is refused.
-- Returns the stored name.
-- Errors: 42501 not allowed; 22023 name too long or with control characters.
create function public.set_staff_display_name(p_user_id uuid, p_display_name text)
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

comment on function public.set_staff_display_name(uuid, text) is
  'Sets or clears (null/blank) one''s own name (server#202). Only for oneself. Returns the stored name.';

revoke execute on function public.set_staff_display_name(uuid, text) from public, anon;
grant execute on function public.set_staff_display_name(uuid, text) to authenticated;

-- -----------------------------------------------------------------------------
-- list_staff: without can_rename
-- -----------------------------------------------------------------------------

drop function public.list_staff(uuid);

-- The staff of an operator.
-- - Owners: everyone, with email and whether they have used this operator
--   yet (signed_in, from seen_at).
-- - Editors: everyone, names only (their own email too).
-- - Drivers: only themselves.
-- display_name: the person's own name once they have used this operator
-- (always for oneself); otherwise null.
-- Not staff of the operator: 42501.
create function public.list_staff(p_operator_id uuid)
returns table (
  user_id uuid,
  role public.staff_role_kind,
  display_name text,
  email text,
  is_me boolean,
  signed_in boolean,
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

revoke execute on function public.list_staff(uuid) from public, anon;
grant execute on function public.list_staff(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- Old names
-- -----------------------------------------------------------------------------

update public.staff_role
   set display_name = null
 where seen_at is not null
   and display_name is not null;

comment on column public.staff_role.display_name is
  'Suggested name only (server#202): what the owner typed when inviting this person. The person''s apps offer it to prefill their own name (staff_profile) when they have none. list_staff never returns it.';
