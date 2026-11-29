-- Staff names and staff invitations for Buspilot Office (server#32).
--
-- Names: two kinds
-- - The person's own name: public.staff_profile, one row per person, set only
--   by the person themself. Before this migration names were read from Auth
--   user metadata (display_name / name). Those are copied here once and
--   removed from the metadata, which is no longer read (people can change it
--   without any checks).
-- - A name the operator gives: staff_role.display_name, per operator, set by
--   the operator's owners (at invitation or later). Only that operator's
--   staff (and the person, through their own staff_role row) see it.
-- - Shown at an operator (list_staff): the person's own name once they have
--   used that operator (staff_role.seen_at: they opened it in Office, joined
--   a shift or ran a checklist there); before that, the name the operator
--   gave. So adding an arbitrary address shows neither whether it has an
--   account nor the name the person uses elsewhere, and owners never write a
--   name other operators see.
-- - Who may read names (list_staff): owners and editors see their operator's
--   staff; drivers see only their own row.
-- - The own profile is deleted with the person's last staff role (data
--   minimisation) and with the Auth user; the operator's name goes with the
--   role. Copies of the name in shift records (checklist_record.user_name)
--   use the person's own name and follow the shift log retention.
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
--   accounts by email. The answer to the owner, what list_staff shows and
--   the quota below are the same for new and existing accounts; the Edge
--   Function also rounds its answer time up to whole 3-second steps, so the
--   invitation email does not show in the response time. One hint remains:
--   if the project's Auth email limit is used up, only new addresses fail
--   (429), because only they need an email.
-- - At most 10 added people per operator and 15 in the whole project per
--   hour (private.staff_invite_log, counts only, kept for a day): invitation
--   emails share the project's hourly email limit (30) with sign-in codes.
--
-- staff_role
-- - Owners keep changing roles and removing staff directly (RLS "owners
--   manage staff"), but may only update role: staff are added through
--   invite-staff (which counts and checks), and created_at, seen_at and the
--   name are the server's.

-- -----------------------------------------------------------------------------
-- Names
-- -----------------------------------------------------------------------------

-- Trims and collapses white space; empty means "no name".
create function private.clean_display_name(p_name text)
returns text
language sql
immutable
set search_path = ''
as $$
  select nullif(btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')), '')
$$;

-- 1-60 characters, trimmed, no control characters (cleaned names only).
create function private.is_display_name(p_name text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_name = btrim(p_name)
     and char_length(p_name) between 1 and 60
     and p_name !~ '[[:cntrl:]]'
$$;

create table public.staff_profile (
  user_id uuid primary key references auth.users (id) on delete cascade,
  -- Same rule as private.is_display_name (inline: checks run with the
  -- caller's rights).
  display_name text not null check (
    display_name = btrim(display_name)
      and char_length(display_name) between 1 and 60
      and display_name !~ '[[:cntrl:]]'
  ),
  updated_at timestamptz not null default now()
);

comment on table public.staff_profile is
  'A staff member''s own display name (one per person, set by the person). Read through list_staff(); written through set_staff_display_name().';

alter table public.staff_profile enable row level security;

create policy "own profile" on public.staff_profile
  for select to authenticated
  using (user_id = (select auth.uid()));

-- Writes go through set_staff_display_name() only.
revoke insert, update, delete on public.staff_profile from anon, authenticated;
revoke all on public.staff_profile from anon;

alter table public.staff_role
  add column display_name text check (
    display_name is null or (
      display_name = btrim(display_name)
        and char_length(display_name) between 1 and 60
        and display_name !~ '[[:cntrl:]]'
    )
  );

comment on column public.staff_role.display_name is
  'Name the operator''s owners gave this person (set_staff_display_name, invite-staff). Shown until the person has used this operator (seen_at) with a name of their own.';

-- When the person first used this operator (Office, a shift, a checklist).
alter table public.staff_role add column seen_at timestamptz;
comment on column public.staff_role.seen_at is
  'When the person first used this operator (opened it in Office, joined a shift or ran a checklist). Until then list_staff shows the name the operator gave, not the person''s own.';

-- People who have signed in since being added count as having used the
-- operator.
update public.staff_role sr
   set seen_at = sr.created_at
  from auth.users u
 where u.id = sr.user_id
   and u.last_sign_in_at >= sr.created_at;

-- The engine reloads staff access on changes of who has which role, not on
-- names or seen_at (live_api migration).
drop trigger notify_live_change on public.staff_role;
create trigger notify_live_change
  after insert or delete or truncate or update of operator_id, user_id, role on public.staff_role
  for each statement execute function private.notify_live_change();

-- Owners update roles and delete through RLS; everything else is the server's.
revoke insert, update on public.staff_role from authenticated;
grant update (role) on public.staff_role to authenticated;

-- Copies the names staff kept in Auth user metadata so far (display_name,
-- else name; cut to 60 characters) and removes the copied keys from the
-- metadata, which is no longer read. Returns the number of names copied.
-- Run once below; a function so the tests can check it.
create function private.import_metadata_display_names()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ids uuid[];
begin
  with source as (
    select u.id,
           private.clean_display_name(left(private.clean_display_name(
             coalesce(u.raw_user_meta_data ->> 'display_name', u.raw_user_meta_data ->> 'name')), 60)) as name
      from auth.users u
     where exists (select 1 from public.staff_role sr where sr.user_id = u.id)
       and (u.raw_user_meta_data ? 'display_name' or u.raw_user_meta_data ? 'name')
  ), copied as (
    insert into public.staff_profile (user_id, display_name)
    select s.id, s.name
      from source s
     where s.name is not null
       and private.is_display_name(s.name)
    on conflict (user_id) do nothing
    returning user_id
  )
  select coalesce(array_agg(user_id), '{}') into v_ids from copied;

  -- Best effort: if the hosted project ever refuses writes to auth.users,
  -- the names are still copied and the metadata is simply no longer read.
  begin
    update auth.users u
       set raw_user_meta_data = u.raw_user_meta_data - 'display_name' - 'name'
     where u.id = any (v_ids);
  exception when insufficient_privilege then
    raise notice 'metadata names copied but not removed: %', sqlerrm;
  end;

  return cardinality(v_ids);
end;
$$;

select private.import_metadata_display_names();

-- The staff member's own display name, never the email. Null if none is set.
-- Used by the shift RPCs (shifts migration) for the copy in records.
create or replace function private.staff_display_name(p_user_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select sp.display_name from public.staff_profile sp where sp.user_id = p_user_id
$$;

-- Lock per person, so profile changes, adding a role and the clean-up below
-- do not race.
create function private.lock_staff_person(p_user_id uuid)
returns void
language sql
volatile
set search_path = ''
as $$
  select pg_advisory_xact_lock(hashtextextended('staff:' || p_user_id::text, 0))
$$;

-- Delete the own profile when the person loses their last staff role.
create function private.staff_profile_drop_unused()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.lock_staff_person(old.user_id);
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
-- seen_at: the person has used the operator
-- -----------------------------------------------------------------------------

-- Office calls this when the signed-in person opens an operator.
create function public.mark_operator_seen(p_operator_id uuid)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  update public.staff_role sr
     set seen_at = now()
   where sr.operator_id = p_operator_id
     and sr.user_id = (select auth.uid())
     and sr.seen_at is null
$$;

comment on function public.mark_operator_seen(uuid) is
  'Marks that the signed-in person has used this operator (Office calls it on opening the operator). From then on list_staff shows their own name there.';

-- Joining a shift or running a checklist (vehicle app) counts too.
create function private.mark_staff_seen()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.user_id is not null then
    update public.staff_role sr
       set seen_at = now()
     where sr.operator_id = new.operator_id
       and sr.user_id = new.user_id
       and sr.seen_at is null;
  end if;
  return null;
end;
$$;

create trigger mark_staff_seen
  after insert on public.shift_crew
  for each row execute function private.mark_staff_seen();
create trigger mark_staff_seen
  after insert on public.checklist_record
  for each row execute function private.mark_staff_seen();

-- -----------------------------------------------------------------------------
-- set_staff_display_name
-- -----------------------------------------------------------------------------

-- Sets (or with null / blank, clears) a name.
-- - For oneself (p_user_id = the caller, staff anywhere): one's own name,
--   shown at every operator once one has signed in there. p_operator_id is
--   ignored.
-- - For someone else: owners of p_operator_id set the name their operator
--   gives that person (staff_role.display_name). It is shown until the
--   person has signed in since being added and has a name of their own.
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
begin
  if v_uid is null or p_user_id is null then
    raise exception 'staff member not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if v_name is not null and not private.is_display_name(v_name) then
    raise exception 'display name must be 1-60 characters without control characters'
      using errcode = 'invalid_parameter_value';
  end if;

  if p_user_id = v_uid then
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
  end if;

  if not private.is_owner(p_operator_id) then
    raise exception 'staff member not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  update public.staff_role sr
     set display_name = v_name
   where sr.operator_id = p_operator_id
     and sr.user_id = p_user_id;
  if not found then
    raise exception 'staff member not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  return v_name;
end;
$$;

comment on function public.set_staff_display_name(uuid, text, uuid) is
  'Sets or clears (null/blank) a name: one''s own name, or (owners of p_operator_id) the name the operator gives a staff member. Returns the stored name.';

-- -----------------------------------------------------------------------------
-- list_staff
-- -----------------------------------------------------------------------------

-- The staff of an operator.
-- - Owners: everyone, with email, whether they have used this operator yet
--   (signed_in, from seen_at), and whether a name the owner gives would show
--   (can_rename: not once the person shows their own name).
-- - Editors: everyone, names only (their own email too).
-- - Drivers: only themselves.
-- display_name: the person's own name once they have used this operator
-- (always for oneself), else the name the operator gave.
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
           sr.display_name as given_name,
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
           (r.me or r.active_here) and r.own_name is not null as shows_own
      from rows r
  )
  select s.user_id,
         s.role,
         case when s.shows_own then s.own_name else s.given_name end,
         case when v_role = 'owner' or s.me then s.email end,
         s.me,
         case when v_role = 'owner' then s.active_here end,
         case when v_role = 'owner' then s.me or not s.shows_own end,
         s.created_at
    from shown s
   order by array_position(array['owner', 'editor', 'driver']::public.staff_role_kind[], s.role),
            case when s.shows_own then s.own_name else s.given_name end nulls last,
            s.created_at,
            s.user_id;
end;
$$;

comment on function public.list_staff(uuid) is
  'Staff of an operator: owners get everyone with email, signed_in and can_rename; editors everyone without other people''s emails; drivers only themselves.';

-- -----------------------------------------------------------------------------
-- add_staff_by_email (service role only; used by the invite-staff Edge Function)
-- -----------------------------------------------------------------------------

-- People added (new or existing accounts): only for the hourly quotas.
create table private.staff_invite_log (
  operator_id uuid not null references public.operator (id) on delete cascade,
  invited_at timestamptz not null default now()
);
create index staff_invite_log_invited_at_idx on private.staff_invite_log (invited_at);
alter table private.staff_invite_log enable row level security;

-- Adds the account with this email to the operator with the role, and the
-- name the operator gives (if any).
-- p_invited_by must be an owner of the operator (the Edge Function passes the
-- verified caller). p_after_invite: the Edge Function's second call, right
-- after it invited the address (not counted again).
-- Returns 'added', 'already_staff' (role and name unchanged) or
-- 'no_account'. The quota is checked before the address is looked up, and
-- 'added' and 'no_account' count alike, so it shows nothing about accounts.
-- Errors: 42501 inviter is not an owner; 22023 bad email or name;
-- BP429 too many people added in the last hour.
create function public.add_staff_by_email(
  p_operator_id uuid,
  p_email text,
  p_role public.staff_role_kind,
  p_invited_by uuid,
  p_display_name text default null,
  p_after_invite boolean default false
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
  if v_name is not null and not private.is_display_name(v_name) then
    raise exception 'display name must be 1-60 characters without control characters'
      using errcode = 'invalid_parameter_value';
  end if;

  if not coalesce(p_after_invite, false) then
    -- One lock for the whole project, so the counts are exact.
    perform pg_advisory_xact_lock(hashtextextended('staff-invite', 0));
    delete from private.staff_invite_log where invited_at < now() - interval '1 day';
    if (select count(*) from private.staff_invite_log l
         where l.operator_id = p_operator_id and l.invited_at > now() - interval '1 hour') >= 10
       or (select count(*) from private.staff_invite_log l
         where l.invited_at > now() - interval '1 hour') >= 15 then
      raise exception 'too many people added in the last hour' using errcode = 'BP429';
    end if;
  end if;

  select u.id into v_user
    from auth.users u
   where lower(u.email) = v_email
     and not u.is_anonymous
     and u.deleted_at is null
   order by u.created_at
   limit 1;

  if v_user is null then
    if not coalesce(p_after_invite, false) then
      insert into private.staff_invite_log (operator_id) values (p_operator_id);
    end if;
    -- The caller sends an invitation email, then calls again.
    return 'no_account';
  end if;

  perform private.lock_staff_person(v_user);

  insert into public.staff_role (operator_id, user_id, role, display_name)
  values (p_operator_id, v_user, p_role, v_name)
  on conflict (operator_id, user_id) do nothing;
  get diagnostics v_inserted = row_count;

  if v_inserted = 1 and not coalesce(p_after_invite, false) then
    insert into private.staff_invite_log (operator_id) values (p_operator_id);
  end if;

  return case when v_inserted = 1 then 'added' else 'already_staff' end;
end;
$$;

comment on function public.add_staff_by_email(uuid, text, public.staff_role_kind, uuid, text, boolean) is
  'Service role only (invite-staff Edge Function): adds the account with this email as staff if p_invited_by owns the operator. Returns added, already_staff or no_account.';

-- -----------------------------------------------------------------------------
-- Privileges
-- -----------------------------------------------------------------------------

revoke execute on function public.set_staff_display_name(uuid, text, uuid) from public, anon;
grant execute on function public.set_staff_display_name(uuid, text, uuid) to authenticated;

revoke execute on function public.list_staff(uuid) from public, anon;
grant execute on function public.list_staff(uuid) to authenticated;

revoke execute on function public.add_staff_by_email(uuid, text, public.staff_role_kind, uuid, text, boolean)
  from public, anon, authenticated;
grant execute on function public.add_staff_by_email(uuid, text, public.staff_role_kind, uuid, text, boolean)
  to service_role;

revoke execute on function public.mark_operator_seen(uuid) from public, anon;
grant execute on function public.mark_operator_seen(uuid) to authenticated;

revoke execute on all functions in schema private from public;
