-- Staff names and staff invitations for Buspilot Office (server#32).
--
-- Names
-- - A staff member's display name lives in public.staff_profile, one row per
--   person (not per operator): it is the person's own name. Before this
--   migration it was read from Auth user metadata (display_name / name). Those
--   names are copied here once; after that the metadata is no longer read
--   (people can change their own metadata without any checks).
-- - Who may change it (set_staff_display_name): the person themself, always;
--   an owner only if the person has no name yet or the name was set by an
--   owner of the same operator (at invitation or later). So an owner cannot
--   overwrite a name the person chose, or one another operator gave.
-- - Who may read it (list_staff): owners and editors see the names of their
--   operator's staff; drivers see only their own row. A name is shown at an
--   operator only once the person has signed in since being added there, or
--   if it was set at that operator. Otherwise an owner could add any address
--   and learn the name the person uses elsewhere. The staff_profile table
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
--   accounts by email. The answer to the owner is the same for new and
--   existing accounts, and list_staff shows "signed in" only for sign-ins
--   after the person was added, so adding an address does not show whether
--   it has an account. (A refused invite because of the email rate limit
--   still hints that it had none.)
-- - Each operator may invite at most 10 new addresses per hour
--   (private.staff_invite_log, counts only, kept for a day): invitation
--   emails share the project's hourly email limit with sign-in codes.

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
  -- true: the person set it; false: an owner set it at set_at_operator.
  set_by_self boolean not null default false,
  set_at_operator uuid references public.operator (id) on delete set null,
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

-- Copies the names staff kept in Auth user metadata so far (display_name,
-- else name; cut to 60 characters) and removes them from the metadata, which
-- is no longer read. Returns the number of names copied. Run once below; a
-- function so the tests can check it.
create function private.import_metadata_display_names()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  with source as (
    select u.id,
           private.clean_display_name(left(private.clean_display_name(
             coalesce(u.raw_user_meta_data ->> 'display_name', u.raw_user_meta_data ->> 'name')), 60)) as name
      from auth.users u
     where exists (select 1 from public.staff_role sr where sr.user_id = u.id)
       and (u.raw_user_meta_data ? 'display_name' or u.raw_user_meta_data ? 'name')
  ), copied as (
    insert into public.staff_profile (user_id, display_name, set_by_self)
    select s.id, s.name, true
      from source s
     where s.name is not null
       and s.name !~ '[[:cntrl:]]'
    on conflict (user_id) do nothing
    returning 1
  ), cleaned as (
    update auth.users u
       set raw_user_meta_data = u.raw_user_meta_data - 'display_name' - 'name'
      from source s
     where u.id = s.id
    returning 1
  )
  select count(*)::integer into v_count from copied;
  return v_count;
end;
$$;

select private.import_metadata_display_names();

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
  -- Serialised with add_staff_by_email, so a role added at the same time is seen.
  perform pg_advisory_xact_lock(hashtextextended('staff:' || old.user_id::text, 0));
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
-- - The person themself (if they are staff anywhere): always.
-- - An owner of p_operator_id, for someone on that operator's staff: only if
--   the person has no name, or an owner of the same operator set it.
-- Returns the stored name.
-- Errors: 42501 not allowed; 22023 name too long or with control characters.
create function public.set_staff_display_name(p_user_id uuid, p_display_name text, p_operator_id uuid default null)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_name text := private.clean_display_name(p_display_name);
  v_self boolean := p_user_id = auth.uid();
begin
  if v_uid is null or p_user_id is null then
    raise exception 'staff member not found or not allowed' using errcode = 'insufficient_privilege';
  end if;

  if v_self then
    if not exists (select 1 from public.staff_role sr where sr.user_id = p_user_id) then
      raise exception 'staff member not found or not allowed' using errcode = 'insufficient_privilege';
    end if;
  elsif not (
    private.is_owner(p_operator_id)
    and exists (select 1 from public.staff_role sr where sr.operator_id = p_operator_id and sr.user_id = p_user_id)
    and not exists (
      select 1 from public.staff_profile sp
       where sp.user_id = p_user_id
         and (sp.set_by_self or sp.set_at_operator is distinct from p_operator_id)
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
    insert into public.staff_profile (user_id, display_name, set_by_self, set_at_operator, updated_at)
    values (p_user_id, v_name, v_self, case when v_self then null else p_operator_id end, now())
    on conflict (user_id) do update
      set display_name = excluded.display_name,
          set_by_self = excluded.set_by_self,
          set_at_operator = excluded.set_at_operator,
          updated_at = excluded.updated_at;
  end if;

  return v_name;
end;
$$;

comment on function public.set_staff_display_name(uuid, text, uuid) is
  'Sets or clears (null/blank) a staff member''s display name: the person themself, or an owner of p_operator_id if the name is unset or was set at that operator. Returns the stored name.';

-- -----------------------------------------------------------------------------
-- list_staff
-- -----------------------------------------------------------------------------

-- The staff of an operator.
-- - Owners: everyone, with email, whether they have signed in since being
--   added (signed_in) and whether the owner may change their name
--   (can_rename).
-- - Editors: everyone, names only (their own email too).
-- - Drivers: only themselves.
-- Names show once the person has signed in since being added, or if they
-- were set at this operator (see the top of this file).
-- Not staff of the operator: 42501.
create function public.list_staff(p_operator_id uuid)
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
           coalesce(u.last_sign_in_at >= sr.created_at, false) as active_here,
           sp.display_name,
           sp.set_by_self,
           sp.set_at_operator
      from public.staff_role sr
      join auth.users u on u.id = sr.user_id
      left join public.staff_profile sp on sp.user_id = sr.user_id
     where sr.operator_id = p_operator_id
       and (v_role in ('owner', 'editor') or sr.user_id = v_uid)
  ), shown as (
    select r.*,
           case when r.user_id = v_uid or r.active_here or r.set_at_operator = p_operator_id
                then r.display_name end as name
      from rows r
  )
  select s.user_id,
         s.role,
         s.name,
         case when v_role = 'owner' or s.user_id = v_uid then s.email end,
         s.user_id = v_uid,
         case when v_role = 'owner' then s.active_here end,
         case when v_role = 'owner' then
           s.user_id = v_uid
           or s.display_name is null
           or (not s.set_by_self and s.set_at_operator = p_operator_id)
         end,
         s.created_at
    from shown s
   order by array_position(array['owner', 'editor', 'driver']::public.staff_role_kind[], s.role),
            s.name nulls last,
            s.created_at,
            s.user_id;
end;
$$;

comment on function public.list_staff(uuid) is
  'Staff of an operator: owners get everyone with email, signed_in and can_rename; editors everyone without other people''s emails; drivers only themselves.';

-- -----------------------------------------------------------------------------
-- add_staff_by_email (service role only; used by the invite-staff Edge Function)
-- -----------------------------------------------------------------------------

-- New addresses invited per operator: only for the hourly quota.
create table private.staff_invite_log (
  operator_id uuid not null references public.operator (id) on delete cascade,
  invited_at timestamptz not null default now()
);
create index staff_invite_log_operator_idx on private.staff_invite_log (operator_id, invited_at);
alter table private.staff_invite_log enable row level security;

-- Adds the account with this email to the operator with the role.
-- p_invited_by must be an owner of the operator (the Edge Function passes the
-- verified caller). If p_display_name is given and the person has no name
-- yet, it is set.
-- Returns 'added', 'already_staff' (role unchanged) or 'no_account' (counted
-- against the operator's 10 invitations per hour).
-- Errors: 42501 inviter is not an owner; 22023 bad email or name;
-- BP429 too many invitations in the last hour.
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
    -- The caller will send an invitation email: count it.
    perform pg_advisory_xact_lock(hashtextextended('staff-invite:' || p_operator_id::text, 0));
    delete from private.staff_invite_log where invited_at < now() - interval '1 day';
    if (select count(*) from private.staff_invite_log l
         where l.operator_id = p_operator_id and l.invited_at > now() - interval '1 hour') >= 10 then
      raise exception 'too many invitations in the last hour' using errcode = 'BP429';
    end if;
    insert into private.staff_invite_log (operator_id) values (p_operator_id);
    return 'no_account';
  end if;

  -- Serialised with the profile clean-up (staff_profile_drop_unused).
  perform pg_advisory_xact_lock(hashtextextended('staff:' || v_user::text, 0));

  insert into public.staff_role (operator_id, user_id, role)
  values (p_operator_id, v_user, p_role)
  on conflict (operator_id, user_id) do nothing;
  get diagnostics v_inserted = row_count;

  if v_name is not null then
    insert into public.staff_profile (user_id, display_name, set_by_self, set_at_operator)
    values (v_user, v_name, false, p_operator_id)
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

revoke execute on function public.set_staff_display_name(uuid, text, uuid) from public, anon;
grant execute on function public.set_staff_display_name(uuid, text, uuid) to authenticated;

revoke execute on function public.list_staff(uuid) from public, anon;
grant execute on function public.list_staff(uuid) to authenticated;

revoke execute on function public.add_staff_by_email(uuid, text, public.staff_role_kind, uuid, text)
  from public, anon, authenticated;
grant execute on function public.add_staff_by_email(uuid, text, public.staff_role_kind, uuid, text)
  to service_role;

revoke execute on all functions in schema private from public;
