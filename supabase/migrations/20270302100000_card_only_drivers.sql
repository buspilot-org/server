-- Drivers without an email address (server#393, last step of
-- buspilot-org/vehicle-app#24), on top of 20270226100000_staff_cards.sql and
-- 20270227100000_card_sign_in.sql.
--
-- An owner adds a driver by name only. The account has no password and no
-- address; a staff card on a shared phone is the only way in.
--
-- Supabase Auth can only make an account and open a session through an
-- address. So such an account has a made-up one at a reserved domain, new and
-- random each time, for two moments only: while it is made (the add-driver
-- Edge Function; add_card_only_driver takes it away) and while a card sign-in
-- runs (lend_card_only_address gives one, recording the card session or a
-- failure takes it away again). In between the account has no address at all:
-- Auth has nothing to send a code, link or password reset to, and nothing to
-- show to the phone. Only another phone where the same driver is signed in
-- could see it from Auth, in the second or so that a sign-in runs.
--
-- What keeps every other way in closed
--   * The access token hook: such an account gets a token only for a card
--     session, or within a minute of lend_card_only_address(), which is
--     called after the right card, phone and PIN.
--   * The database refuses a password, a phone number and any other address
--     on such an account, and any role but driver at its own operator.
--
-- When the person leaves, the role ends at once (and with it the card and its
-- sessions). The account goes later, when no shift, checklist record
-- or entry of the staff card log refers to it any more (private.purge_card_only_accounts).

create table private.card_only_account (
  user_id uuid primary key references auth.users (id) on delete cascade,
  -- The operator that made it. No foreign key: the account may outlive its
  -- operator until the next purge.
  operator_id uuid not null,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  -- A card sign-in is running: until then Auth may open one session.
  sign_in_until timestamptz
);

create index card_only_account_operator_id_idx on private.card_only_account (operator_id, created_at);
create index card_only_account_created_by_idx on private.card_only_account (created_by) where created_by is not null;

comment on table private.card_only_account is
  'Accounts of drivers without an email address (server#393): made by one operator, sign in only with a staff card. Written only through functions.';

revoke all on private.card_only_account from public, anon, authenticated;

comment on column public.staff_role.self_signed_in_at is
  'When the person first opened this operator in a session of their own (email code or passkey; server#391), set by mark_own_sign_in(); needed for a staff card. For a driver without an email address (server#393): when the operator made the account. Unlike seen_at, not set by a shift on a bus screen.';

-- The domain of the made-up addresses. `.invalid` never receives mail
-- (RFC 6761). The add-driver Edge Function uses the same one.
create function private.card_only_address()
returns text
language sql
volatile
set search_path = ''
as $$
  select 'driver-' || gen_random_uuid() || '@no-email.buspilot.invalid'
$$;

create function private.is_card_only_account(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from private.card_only_account a where a.user_id = p_user_id)
$$;

revoke execute on function private.card_only_address(), private.is_card_only_account(uuid) from public;

-- -----------------------------------------------------------------------------
-- What such an account can never be or have
-- -----------------------------------------------------------------------------

create function private.staff_role_card_only_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1 from private.card_only_account a
     where a.user_id = new.user_id and (new.role <> 'driver' or new.operator_id <> a.operator_id)
  ) then
    raise exception 'a driver without an email address can only be a driver of the operator that added them'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger staff_role_card_only_check
  before insert or update on public.staff_role
  for each row execute function private.staff_role_card_only_check();

create function private.card_only_account_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.deleted_at is null
    and (coalesce(new.encrypted_password, '') <> ''
      or coalesce(new.phone, '') <> '' or coalesce(new.phone_change, '') <> ''
      or coalesce(new.email_change, '') <> ''
      or (coalesce(new.email, '') <> '' and new.email not like 'driver-%@no-email.buspilot.invalid'))
    and private.is_card_only_account(new.id) then
    raise exception 'This account signs in only with a staff card.' using errcode = '42501';
  end if;
  return new;
end;
$$;

-- No WHEN clause: see account_address_guard.
create trigger card_only_account_guard
  before update on auth.users
  for each row execute function private.card_only_account_guard();

revoke execute on function private.staff_role_card_only_check(), private.card_only_account_guard() from public;

-- -----------------------------------------------------------------------------
-- Adding one (add-driver Edge Function, service role)
-- -----------------------------------------------------------------------------

-- Errors: 42501 p_by is not an owner; 22023 bad name; BP429 50 a day.
create function private.check_add_card_only_driver(p_operator_id uuid, p_by uuid, p_display_name text)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.staff_role sr
     where sr.operator_id = p_operator_id and sr.user_id = p_by and sr.role = 'owner'
  ) or private.is_bus_account(p_by) then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if not coalesce(private.is_display_name(private.clean_display_name(p_display_name)), false) then
    raise exception 'display name must be 1-60 characters without control characters'
      using errcode = 'invalid_parameter_value';
  end if;
  -- The purge keeps accounts for a day, so removed ones count too.
  if (select count(*) from private.card_only_account a
       where a.operator_id = p_operator_id and a.created_at > now() - interval '1 day') >= 50 then
    raise exception 'too many drivers added today' using errcode = 'BP429';
  end if;
end;
$$;

revoke execute on function private.check_add_card_only_driver(uuid, uuid, text) from public;

-- Asked before Auth makes the account, so that nobody else can have accounts
-- made.
create function public.may_add_card_only_driver(p_operator_id uuid, p_by uuid, p_display_name text)
returns void
language sql
stable
security definer
set search_path = ''
as $$
  select private.check_add_card_only_driver(p_operator_id, p_by, p_display_name)
$$;

comment on function public.may_add_card_only_driver(uuid, uuid, text) is
  'Raises unless p_by, an owner, may add a driver without an email address now (server#393). Service role only (add-driver Edge Function).';

-- Makes an account that Auth just made (nothing else has used it) such a
-- driver, and takes its address, password and identity away.
create function public.add_card_only_driver(p_operator_id uuid, p_user_id uuid, p_by uuid, p_display_name text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform private.lock_for_card(p_operator_id, p_user_id, p_by);
  -- One at a time per operator, so that the count is exact.
  perform pg_advisory_xact_lock(hashtextextended('card-only:' || p_operator_id::text, 0));
  perform private.check_add_card_only_driver(p_operator_id, p_by, p_display_name);
  if not exists (
    select 1 from auth.users u
     where u.id = p_user_id and not u.is_anonymous and u.deleted_at is null
       and u.email like 'driver-%@no-email.buspilot.invalid'
       and u.created_at > now() - interval '10 minutes')
     or private.is_card_only_account(p_user_id)
     or private.is_special_account(p_user_id)
     or exists (select 1 from public.staff_role sr where sr.user_id = p_user_id)
     or exists (select 1 from auth.sessions s where s.user_id = p_user_id) then
    raise exception 'not a new account' using errcode = 'invalid_parameter_value';
  end if;

  -- Auth keeps the address in the identity and its metadata too, and sets a
  -- random password on accounts made without one.
  delete from auth.identities i where i.user_id = p_user_id;
  update auth.users u
     set email = null, encrypted_password = null, raw_user_meta_data = '{}'::jsonb
   where u.id = p_user_id;
  insert into private.card_only_account (user_id, operator_id, created_by) values (p_user_id, p_operator_id, p_by);
  insert into public.staff_role (operator_id, user_id, role, self_signed_in_at)
  values (p_operator_id, p_user_id, 'driver', now());
  -- The name the owner typed: nobody else can give it before the first
  -- sign-in. The driver can change it in Crew.
  insert into public.staff_profile (user_id, display_name, updated_at)
  values (p_user_id, private.clean_display_name(p_display_name), now());
end;
$$;

comment on function public.add_card_only_driver(uuid, uuid, uuid, text) is
  'Makes a new Auth account a driver without an email address, who signs in only with a staff card (server#393). Service role only (add-driver Edge Function); p_by must be an owner.';

-- -----------------------------------------------------------------------------
-- An address for the moment of a card sign-in
-- -----------------------------------------------------------------------------

-- Called after card_sign_in() said ok for an account without an address of its
-- own. Null: no such account, the card changed in between, or another sign-in
-- of the person is running (a minute at most): replacing its address would
-- make Auth create a new account for the old one.
create function public.lend_card_only_address(p_user_id uuid, p_card_id uuid, p_pin_version uuid)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_operator uuid;
  v_address text := private.card_only_address();
begin
  select a.operator_id into v_operator from private.card_only_account a where a.user_id = p_user_id;
  if v_operator is null then
    return null;
  end if;
  perform private.lock_for_card(v_operator, p_user_id, null);
  if not exists (
    select 1 from private.staff_card c
     where c.id = p_card_id and c.user_id = p_user_id and c.operator_id = v_operator
       and c.locked_at is null and c.pin_hash is not null and c.pin_version = p_pin_version
  ) or not private.card_person_ok(v_operator, p_user_id)
     or private.card_only_sign_in_open(p_user_id) then
    return null;
  end if;
  update auth.users u set email = v_address where u.id = p_user_id;
  update private.card_only_account a set sign_in_until = now() + interval '1 minute' where a.user_id = p_user_id;
  return v_address;
end;
$$;

comment on function public.lend_card_only_address(uuid, uuid, uuid) is
  'A made-up address for a driver without one, until the card sign-in is recorded (server#393). Service role only (card-sign-in Edge Function); it must never leave the server.';

-- For a sign-in that failed: the next one need not wait for the minute. Only
-- the address given, not one lent since.
create function public.return_card_only_address(p_user_id uuid, p_address text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform 1 from auth.users u where u.id = p_user_id and u.email = p_address for no key update;
  if found then
    perform private.take_back_card_only_address(p_user_id);
  end if;
end;
$$;

comment on function public.return_card_only_address(uuid, text) is
  'Takes a lent address away after a failed card sign-in (server#393). Service role only (card-sign-in Edge Function).';

revoke execute on function
  public.may_add_card_only_driver(uuid, uuid, text),
  public.add_card_only_driver(uuid, uuid, uuid, text),
  public.lend_card_only_address(uuid, uuid, uuid),
  public.return_card_only_address(uuid, text)
from public, anon, authenticated;
grant execute on function
  public.may_add_card_only_driver(uuid, uuid, text),
  public.add_card_only_driver(uuid, uuid, uuid, text),
  public.lend_card_only_address(uuid, uuid, uuid),
  public.return_card_only_address(uuid, text)
to service_role;

create function private.take_back_card_only_address(p_user_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if private.is_card_only_account(p_user_id) then
    update auth.users u set email = null where u.id = p_user_id and u.email is not null;
    update private.card_only_account a set sign_in_until = null
     where a.user_id = p_user_id and a.sign_in_until is not null;
  end if;
end;
$$;

-- In the transaction of record_card_session(), so before the refresh whose
-- tokens the phone gets.
create function private.card_session_take_back_address()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.take_back_card_only_address(new.user_id);
  return null;
end;
$$;

create trigger card_session_take_back_address after insert on private.card_session
  for each row execute function private.card_session_take_back_address();

revoke execute on function private.take_back_card_only_address(uuid), private.card_session_take_back_address() from public;

-- -----------------------------------------------------------------------------
-- The access token hook: one refusal more
-- -----------------------------------------------------------------------------

-- Null for all other accounts. Otherwise whether a session that is no card
-- session may get a token: only while a card sign-in runs.
create function private.card_only_sign_in_open(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(a.sign_in_until > now(), false) from private.card_only_account a where a.user_id = p_user_id
$$;

revoke execute on function private.card_only_sign_in_open(uuid) from public;

-- As in 20270227100000_card_sign_in.sql, plus the part marked #393.
create or replace function public.custom_access_token_hook(event jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_amr jsonb := coalesce(event -> 'claims' -> 'amr', '[]'::jsonb);
  v_password boolean;
  v_user_id uuid := nullif(event ->> 'user_id', '')::uuid;
  v_session text := event -> 'claims' ->> 'session_id';
  v_until timestamptz;
begin
  -- amr entries are objects ({"method": "password", ...}); the plain string
  -- form (RFC 8176) is matched too, so a format change fails closed.
  v_password := coalesce(event ->> 'authentication_method', '') = 'password'
    or (jsonb_typeof(v_amr) = 'array'
        and (v_amr @> '[{"method": "password"}]'::jsonb or v_amr @> '["password"]'::jsonb));

  -- A rider's anonymous session never becomes an account with an email address
  -- (trigger account_address_guard above). Should one exist, it gets no
  -- token: its address was never checked.
  if jsonb_typeof(v_amr) = 'array'
    and (v_amr @> '[{"method": "anonymous"}]'::jsonb or v_amr @> '["anonymous"]'::jsonb)
    and (event -> 'claims' -> 'is_anonymous') is distinct from 'true'::jsonb then
    return jsonb_build_object('error', jsonb_build_object(
      'http_code', 403,
      'message', 'Sign in with the code sent by email.'
    ));
  end if;

  if v_password then
    if v_user_id is null or not private.review_account_roles_ok(v_user_id) then
      return jsonb_build_object('error', jsonb_build_object(
        'http_code', 403,
        'message', 'Sign in with the code sent by email.'
      ));
    end if;
  elsif v_user_id is not null
    and exists (select 1 from private.review_account ra where ra.user_id = v_user_id) then
    return jsonb_build_object('error', jsonb_build_object(
      'http_code', 403,
      'message', 'This account signs in with its password.'
    ));
  end if;

  -- #392: a session opened with a staff card gets a new token only while the
  -- card, the phone and the person's role allow it, and a short one, since
  -- nothing checks a token again before it ends. All other sessions are not in
  -- private.card_session and pass unchanged.
  if v_session ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    v_until := private.card_session_token_until(v_session::uuid);
    if v_until <= now() then
      return jsonb_build_object('error', jsonb_build_object(
        'http_code', 403,
        'message', 'Scan your staff card again.'
      ));
    elsif v_until is not null then
      return jsonb_build_object('claims', jsonb_set(event -> 'claims', '{exp}',
        to_jsonb(least((event -> 'claims' ->> 'exp')::bigint, floor(extract(epoch from v_until))::bigint)))
        -- #393: another sign-in may be running, so there may be an address.
        || case when private.is_card_only_account(v_user_id) then '{"email": ""}'::jsonb else '{}'::jsonb end);
    end if;
  end if;

  -- #393: not a card session. A driver without an email address gets a token
  -- only while a card sign-in runs, whatever way in was used.
  if not private.card_only_sign_in_open(v_user_id) then
    return jsonb_build_object('error', jsonb_build_object(
      'http_code', 403,
      'message', 'Sign in with your staff card.'
    ));
  end if;

  return jsonb_build_object('claims', event -> 'claims');
end
$$;

-- -----------------------------------------------------------------------------
-- add_staff_by_email: not at .invalid
-- -----------------------------------------------------------------------------

-- As in 20261203100000_staff.sql, plus the refusal of `.invalid`: bus screens
-- and drivers without an address cannot be added anywhere by email.
create or replace function public.add_staff_by_email(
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

  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or char_length(v_email) > 254 or v_email ~ '[.@]invalid\.*$' then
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

-- -----------------------------------------------------------------------------
-- list_staff: who has no address
-- -----------------------------------------------------------------------------

drop function public.list_staff(uuid);

-- As in 20270126100000_bus_screen.sql, plus card_only: a driver without an
-- email address. Their name shows at once, since this operator gave it, and
-- their address never does (it may exist for a moment, see above).
create function public.list_staff(p_operator_id uuid)
returns table (
  user_id uuid,
  role public.staff_role_kind,
  display_name text,
  email text,
  is_me boolean,
  signed_in boolean,
  added_at timestamptz,
  card_only boolean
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
     and sr.user_id = v_uid
     and not private.is_bus_account(v_uid);
  if v_role is null then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;

  return query
  with rows as (
    select sr.user_id,
           sr.role,
           sr.created_at,
           case when co.user_id is null then u.email::text end as email,
           sr.user_id = v_uid as me,
           sr.seen_at is not null as active_here,
           co.user_id is not null as only_card,
           sp.display_name as own_name
      from public.staff_role sr
      join auth.users u on u.id = sr.user_id
      left join public.staff_profile sp on sp.user_id = sr.user_id
      left join private.card_only_account co on co.user_id = sr.user_id
     where sr.operator_id = p_operator_id
       and (v_role in ('owner', 'editor') or sr.user_id = v_uid)
       and not exists (select 1 from private.bus_account b where b.user_id = sr.user_id)
  ), shown as (
    select r.*,
           case when r.me or r.active_here or r.only_card then r.own_name end as name
      from rows r
  )
  select s.user_id,
         s.role,
         s.name,
         case when v_role = 'owner' or s.me then s.email end,
         s.me,
         case when v_role = 'owner' then s.active_here end,
         s.created_at,
         s.only_card
    from shown s
   order by array_position(array['owner', 'editor', 'driver']::public.staff_role_kind[], s.role),
            s.name nulls last,
            s.created_at,
            s.user_id;
end;
$$;

comment on function public.list_staff(uuid) is
  'Staff of an operator: owners see everyone with email and signed_in, editors everyone without them, drivers only themselves. display_name is the person''s own name once they have used the operator. card_only: a driver without an email address (server#393), with the name the operator gave.';

revoke execute on function public.list_staff(uuid) from public, anon;
grant execute on function public.list_staff(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- set_staff_display_name: not blank for a driver without an address
-- -----------------------------------------------------------------------------

-- As in 20270115100000_names_cleanup.sql, plus the part marked #393.
create or replace function public.set_staff_display_name(p_user_id uuid, p_display_name text)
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

  -- #393: without a name and an address nobody could tell who it is.
  if v_name is null and private.is_card_only_account(p_user_id) then
    raise exception 'a driver without an email address needs a name' using errcode = 'invalid_parameter_value';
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

-- -----------------------------------------------------------------------------
-- Every hour: addresses left over, accounts nobody needs any more
-- -----------------------------------------------------------------------------

-- A sign-in that broke off before it was recorded or returned its address.
create function private.sweep_card_only_addresses()
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  r record;
begin
  for r in
    select a.user_id from private.card_only_account a where a.sign_in_until <= now() order by a.user_id
  loop
    perform 1 from auth.users u where u.id = r.user_id for no key update;
    perform private.take_back_card_only_address(r.user_id)
      from private.card_only_account a where a.user_id = r.user_id and a.sign_in_until <= now();
  end loop;
end;
$$;

-- An account goes when the person is no longer staff and no shift, checklist
-- record or entry of the staff card log refers to it (the log says for a year
-- who made the card, and would go with the account). Its shifts and
-- records are all at its own operator (staff_role_card_only_check). Also gone:
-- accounts at the made-up domain that never became a driver, when add-driver
-- broke off or an address was taken back just before Auth made a link for it.
create function private.purge_card_only_accounts()
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  delete from auth.users u
   where u.email like 'driver-%@no-email.buspilot.invalid'
     and u.created_at < now() - interval '1 hour'
     and not private.is_card_only_account(u.id)
     and not exists (select 1 from public.staff_role sr where sr.user_id = u.id);

  delete from auth.users u
   using private.card_only_account a
   where a.user_id = u.id
     and a.created_at < now() - interval '1 day'
     and not exists (select 1 from public.staff_role sr where sr.user_id = a.user_id)
     and not exists (select 1 from public.shift_crew c where c.user_id = a.user_id)
     and not exists (select 1 from public.shift s
                      where s.operator_id = a.operator_id and a.user_id in (s.started_by, s.ended_by))
     and not exists (select 1 from public.checklist_record c where c.user_id = a.user_id)
     and not exists (select 1 from private.staff_card_event e where e.user_id = a.user_id);
end;
$$;

revoke execute on function private.sweep_card_only_addresses(), private.purge_card_only_accounts() from public;

-- Two jobs, so that an error in one does not stop the other.
select cron.schedule('buspilot-sweep-card-only-addresses', '38 * * * *', 'select private.sweep_card_only_addresses()');
select cron.schedule('buspilot-purge-card-only-accounts', '39 * * * *', 'select private.purge_card_only_accounts()');
