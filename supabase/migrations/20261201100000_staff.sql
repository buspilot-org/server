-- Staff names and staff invitations for Buspilot Office (server#32).
--
-- Names
-- - A staff member's display name lives in public.staff_profile, one row per
--   person (not per operator): it is the person's own name. Before this
--   migration it was read from Auth user metadata (display_name / name). Those
--   names are copied here once; after that the metadata is no longer read
--   (people can change their own metadata without any checks).
-- - Who may change it: the person themself, and the owners of an operator
--   the person works for (set_staff_display_name). A person who works for two
--   operators has one name, so an owner's change shows at both.
-- - Who may read it (list_staff): owners and editors see the names of their
--   operator's staff; drivers see only their own row. The staff_profile table
--   itself only shows a person their own row.
-- - The profile is deleted with the person's last staff role (data
--   minimisation) and with the Auth user. Copies of the name in shift
--   records (checklist_record.user_name) follow the shift log retention.
--
-- Emails
-- - Staff emails are Auth data (auth.users). list_staff returns them to
--   owners only; everyone gets their own.
--
-- Invitations
-- - The invite-staff Edge Function (supabase/functions/invite-staff) checks
--   the caller, then calls add_staff_by_email() with the service role. If
--   the email has no account yet, the function invites it with Supabase's
--   invite email and calls add_staff_by_email() again.
--   add_staff_by_email() is not callable by the API roles: it looks up
--   accounts by email.

-- -----------------------------------------------------------------------------
-- Profile
-- -----------------------------------------------------------------------------

create table public.staff_profile (
  user_id uuid primary key references auth.users (id) on delete cascade,
  -- Plain text, trimmed, 1-60 characters, no control characters.
  display_name text not null
    check (
      display_name = btrim(display_name)
      and char_length(display_name) between 1 and 60
      and display_name !~ '[[:cntrl:]]'
    ),
  updated_at timestamptz not null default now()
);

comment on table public.staff_profile is
  'Display name of a staff member (one per person). Read through list_staff(); written through set_staff_display_name().';

alter table public.staff_profile enable row level security;

create policy "own profile" on public.staff_profile
  for select to authenticated
  using (user_id = (select auth.uid()));

-- Writes go through set_staff_display_name() only.
revoke insert, update, delete on public.staff_profile from anon, authenticated;
revoke all on public.staff_profile from anon;

-- Trims and collapses white space; empty means "no name".
create function private.clean_display_name(p_name text)
returns text
language sql
immutable
set search_path = ''
as $$
  select nullif(btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')), '')
$$;

-- Copy the names that were kept in Auth user metadata so far.
insert into public.staff_profile (user_id, display_name)
select u.id, left(n.name, 60)
  from auth.users u
  cross join lateral (
    select private.clean_display_name(coalesce(u.raw_user_meta_data ->> 'display_name', u.raw_user_meta_data ->> 'name')) as name
  ) n
 where n.name is not null
   and n.name !~ '[[:cntrl:]]'
   and exists (select 1 from public.staff_role sr where sr.user_id = u.id)
on conflict (user_id) do nothing;

-- The staff member's display name, never the email. Null if none is set.
-- Used by the shift RPCs (shifts migration).
create or replace function private.staff_display_name(p_user_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select sp.display_name from public.staff_profile sp where sp.user_id = p_user_id
$$;

-- Delete the profile when the person loses their last staff role.
create function private.staff_profile_drop_unused()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.staff_role sr where sr.user_id = old.user_id) then
    delete from public.staff_profile sp where sp.user_id = old.user_id;
  end if;
  return null;
end;
$$;

create trigger staff_profile_drop_unused
  after delete on public.staff_role
  for each row execute function private.staff_profile_drop_unused();

-- -----------------------------------------------------------------------------
-- set_staff_display_name
-- -----------------------------------------------------------------------------

-- Sets (or with null / blank, clears) a staff member's display name.
-- Allowed for the person themself (if they are staff anywhere) and for owners
-- of an operator the person works for. Returns the stored name.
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
  if v_uid is null
     or p_user_id is null
     or not exists (select 1 from public.staff_role sr where sr.user_id = p_user_id)
     or not (
       p_user_id = v_uid
       or exists (
         select 1
           from public.staff_role target
           join public.staff_role me
             on me.operator_id = target.operator_id
            and me.user_id = v_uid
            and me.role = 'owner'
          where target.user_id = p_user_id
       )
     ) then
    raise exception 'staff member not found or not allowed' using errcode = 'insufficient_privilege';
  end if;

  if v_name is not null and (char_length(v_name) > 60 or v_name ~ '[[:cntrl:]]') then
    raise exception 'display name must be 1-60 characters without control characters'
      using errcode = 'invalid_parameter_value';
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
  'Sets or clears (null/blank) a staff member''s display name (the person themself, or owners of an operator they work for). Returns the stored name.';

-- -----------------------------------------------------------------------------
-- list_staff
-- -----------------------------------------------------------------------------

-- The staff of an operator.
-- - Owners: everyone, with email and whether they have signed in yet.
-- - Editors: everyone, names only (their own email too).
-- - Drivers: only themselves.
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
  select sr.user_id,
         sr.role,
         private.staff_display_name(sr.user_id),
         case when v_role = 'owner' or sr.user_id = v_uid then u.email::text end,
         sr.user_id = v_uid,
         case when v_role = 'owner' then u.last_sign_in_at is not null end,
         sr.created_at
    from public.staff_role sr
    join auth.users u on u.id = sr.user_id
   where sr.operator_id = p_operator_id
     and (v_role in ('owner', 'editor') or sr.user_id = v_uid)
   order by array_position(array['owner', 'editor', 'driver']::public.staff_role_kind[], sr.role),
            private.staff_display_name(sr.user_id) nulls last,
            sr.created_at,
            sr.user_id;
end;
$$;

comment on function public.list_staff(uuid) is
  'Staff of an operator: owners get everyone with email and signed_in; editors everyone without other people''s emails; drivers only themselves.';

-- -----------------------------------------------------------------------------
-- add_staff_by_email (service role only; used by the invite-staff Edge Function)
-- -----------------------------------------------------------------------------

-- Adds the account with this email to the operator with the role.
-- p_invited_by must be an owner of the operator (the Edge Function passes the
-- verified caller). If p_display_name is given and the person has no name
-- yet, it is set.
-- Returns 'added', 'already_staff' (role unchanged) or 'no_account'.
-- Errors: 42501 inviter is not an owner; 22023 bad email or name.
create function public.add_staff_by_email(
  p_operator_id uuid,
  p_email text,
  p_role public.staff_role_kind,
  p_invited_by uuid,
  p_display_name text default null
)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_name text := private.clean_display_name(p_display_name);
  v_user uuid;
  v_inserted int;
begin
  if p_role is null or not exists (
    select 1 from public.staff_role sr
     where sr.operator_id = p_operator_id
       and sr.user_id = p_invited_by
       and sr.role = 'owner'
  ) then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;

  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or char_length(v_email) > 254 then
    raise exception 'invalid email address' using errcode = 'invalid_parameter_value';
  end if;
  if v_name is not null and (char_length(v_name) > 60 or v_name ~ '[[:cntrl:]]') then
    raise exception 'display name must be 1-60 characters without control characters'
      using errcode = 'invalid_parameter_value';
  end if;

  select u.id into v_user
    from auth.users u
   where lower(u.email) = v_email
     and not u.is_anonymous
     and u.deleted_at is null
   order by u.created_at
   limit 1;
  if v_user is null then
    return 'no_account';
  end if;

  insert into public.staff_role (operator_id, user_id, role)
  values (p_operator_id, v_user, p_role)
  on conflict (operator_id, user_id) do nothing;
  get diagnostics v_inserted = row_count;

  if v_name is not null then
    insert into public.staff_profile (user_id, display_name)
    values (v_user, v_name)
    on conflict (user_id) do nothing;
  end if;

  return case when v_inserted = 1 then 'added' else 'already_staff' end;
end;
$$;

comment on function public.add_staff_by_email(uuid, text, public.staff_role_kind, uuid, text) is
  'Service role only (invite-staff Edge Function): adds the account with this email as staff if p_invited_by owns the operator. Returns added, already_staff or no_account.';

-- -----------------------------------------------------------------------------
-- Privileges
-- -----------------------------------------------------------------------------

revoke execute on function public.set_staff_display_name(uuid, text) from public, anon;
grant execute on function public.set_staff_display_name(uuid, text) to authenticated;

revoke execute on function public.list_staff(uuid) from public, anon;
grant execute on function public.list_staff(uuid) to authenticated;

revoke execute on function public.add_staff_by_email(uuid, text, public.staff_role_kind, uuid, text)
  from public, anon, authenticated;
grant execute on function public.add_staff_by_email(uuid, text, public.staff_role_kind, uuid, text)
  to service_role;

revoke execute on all functions in schema private from public;
