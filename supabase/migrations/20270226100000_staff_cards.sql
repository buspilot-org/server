-- Staff cards (server#391, step 2 of buspilot-org/vehicle-app#24): the cards,
-- their start codes, the sessions opened with them, and the log.
--
-- A driver will sign in on a shared phone (20270225100000_shared_phones.sql)
-- with a printed card (a secret in a QR code) and a PIN. This migration holds
-- what Office needs to make and cancel cards, and the rules that end a card's
-- sessions. Signing in itself comes with server#392, so nothing writes a
-- private.card_session yet.
--
-- Who can have a card
--   * To make one, the person must be a driver at the operator and must have
--     opened it once after signing in themself (staff_role.self_signed_in_at,
--     set by mark_own_sign_in). An operator can add any address as a driver
--     without the person agreeing; without this, a card would open a
--     stranger's account. seen_at is not enough: a shift started on a bus
--     screen sets it too.
--   * To sign in with it, driver at this operator must be the person's only
--     staff role, and the account no support, app review or bus account
--     (private.card_person_ok). Office does not learn about roles elsewhere.
--
-- Order of locks: the accounts (auth.users), the person
-- (private.lock_staff_person), the operator, the card, the phone,
-- auth.sessions, private.card_session. Changing or removing a role locks its
-- staff_role row first, and deleting an operator locks the operator first. In
-- the same moment as such a deletion, or as the deletion of the person's
-- account, Postgres may cancel one of the two; nothing is left half done.

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------

alter table public.staff_role add column self_signed_in_at timestamptz;

comment on column public.staff_role.self_signed_in_at is
  'When the person first opened this operator in a session of their own (email code or passkey; server#391). Set only by mark_own_sign_in(); needed for a staff card. Unlike seen_at, not set by a shift on a bus screen.';

-- One row per card in use. Cancelling a card deletes it; the log keeps what
-- happened. No foreign keys to staff_role, operator or auth.users on purpose:
-- the trigger on staff_role below removes the card with the role (also when
-- the operator or the account is deleted), under the person's lock. A foreign
-- key would lock those rows after the person, the wrong way round.
create table private.staff_card (
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null,
  user_id uuid not null,
  -- Printed on the card, to tell cards apart. Not secret.
  card_number text not null check (card_number ~ '^[A-HJ-NP-Z2-9]{4}$'),
  -- SHA-256 of the secret in the QR code (130 random bits).
  secret_hash text not null unique,
  created_by uuid,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  -- bcrypt over the PIN's HMAC with the card's secret as key (server#392).
  pin_hash text,
  -- bcrypt of the open start code; null once it is used.
  start_code_hash text,
  start_code_expires_at timestamptz,
  start_code_tries integer not null default 0,
  -- Wrong PINs since the last right one, the 15-minute wait, and the lock
  -- that only a new start code lifts.
  wrong_in_a_row integer not null default 0,
  wait_until timestamptz,
  locked_at timestamptz,
  unique (operator_id, user_id),
  unique (operator_id, card_number)
);

create index staff_card_user_id_idx on private.staff_card (user_id);

comment on table private.staff_card is
  'Staff cards in use, one per person and operator (server#391). Only hashes; written only through functions.';

-- The sessions opened with a card. The access token hook will know a card
-- session only by this row (server#392), so a row must outlive its session:
-- no foreign keys, and private.purge_staff_cards() removes it only when the
-- session is gone and at the earliest 24 hours after its end.
create table private.card_session (
  session_id uuid primary key,
  user_id uuid not null,
  operator_id uuid not null,
  card_id uuid not null,
  phone_id uuid not null,
  started_at timestamptz not null default now(),
  expires_at timestamptz not null,
  ended_at timestamptz
);

create index card_session_user_id_idx on private.card_session (user_id);
create index card_session_card_id_idx on private.card_session (card_id);
create index card_session_phone_id_idx on private.card_session (phone_id);

comment on table private.card_session is
  'Auth sessions opened with a staff card (server#391). To end one, use private.end_card_sessions(): it deletes the Auth session and marks the row, never the row alone.';

create table private.staff_card_event (
  id bigint generated always as identity primary key,
  operator_id uuid not null references public.operator (id) on delete cascade,
  at timestamptz not null default now(),
  kind text not null check (kind in (
    'card_made', 'card_cancelled', 'start_code_made', 'pin_set', 'pin_changed', 'signed_in',
    'wrong_start_code', 'wrong_pin', 'waiting', 'locked', 'phone_registered', 'phone_removed'
  )),
  -- For card_cancelled.
  reason text check (reason in ('replaced', 'cancelled', 'left', 'role_changed')),
  -- The driver; null for phones.
  user_id uuid references auth.users (id) on delete cascade,
  card_number text,
  phone_id uuid,
  phone_name text,
  -- Who did it, for what the office does, with their name as it was then
  -- (null if they had set none).
  by_user_id uuid references auth.users (id) on delete set null,
  by_name text,
  by_support boolean not null default false
);

create index staff_card_event_operator_id_idx on private.staff_card_event (operator_id, id desc);
create index staff_card_event_user_id_idx on private.staff_card_event (user_id, operator_id, id desc) where user_id is not null;
create index staff_card_event_by_user_id_idx on private.staff_card_event (by_user_id) where by_user_id is not null;
create index staff_card_event_at_idx on private.staff_card_event (at);

comment on table private.staff_card_event is
  'Log of staff cards and shared phones (server#391). Wrong tries, waits and locks are kept for 30 days, the rest for one year. Never a PIN, code, secret or hash.';

revoke all on private.staff_card, private.card_session, private.staff_card_event from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------

-- Support, app review and bus accounts.
create function private.is_special_account(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from private.support_agent x where x.user_id = p_user_id)
      or exists (select 1 from private.review_account x where x.user_id = p_user_id)
      or exists (select 1 from private.bus_account x where x.user_id = p_user_id)
$$;

-- May a card of this operator open a session for this person now?
create function private.card_person_ok(p_operator_id uuid, p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
           select 1 from public.staff_role sr
            where sr.operator_id = p_operator_id and sr.user_id = p_user_id and sr.role = 'driver')
     and not exists (
           select 1 from public.staff_role sr
            where sr.user_id = p_user_id and sr.operator_id <> p_operator_id)
     and not private.is_special_account(p_user_id)
     and exists (select 1 from auth.users u where u.id = p_user_id and u.deleted_at is null)
$$;

-- A real owner or editor of the operator (not support, not a bus account).
create function private.is_card_office(p_operator_id uuid, p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.staff_role sr
     where sr.operator_id = p_operator_id and sr.user_id = p_user_id and sr.role in ('owner', 'editor')
       and not exists (select 1 from private.bus_account b where b.user_id = sr.user_id))
$$;

-- Writes nothing while the operator or the person is being deleted.
create function private.log_staff_card(
  p_operator_id uuid,
  p_kind text,
  p_user_id uuid default null,
  p_card_number text default null,
  p_reason text default null,
  p_phone_id uuid default null,
  p_phone_name text default null,
  p_by uuid default null
)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  insert into private.staff_card_event
    (operator_id, kind, user_id, card_number, reason, phone_id, phone_name, by_user_id, by_name, by_support)
  select p_operator_id, p_kind, p_user_id, p_card_number, p_reason, p_phone_id, p_phone_name,
         (select u.id from auth.users u where u.id = p_by),
         (select sp.display_name from public.staff_profile sp where sp.user_id = p_by),
         exists (select 1 from private.support_agent sa where sa.user_id = p_by)
           and not private.is_card_office(p_operator_id, p_by)
   where exists (select 1 from public.operator o where o.id = p_operator_id)
     and (p_user_id is null or exists (select 1 from auth.users u where u.id = p_user_id))
$$;

-- Ends card sessions: the Auth session (with its refresh tokens) is deleted
-- and the row marked, in one transaction. auth.sessions first, the order in
-- which signing out in Auth takes them too.
create function private.end_card_sessions(p_session_ids uuid[])
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if coalesce(cardinality(p_session_ids), 0) = 0 then
    return;
  end if;
  perform 1 from auth.sessions s where s.id = any (p_session_ids) order by s.id for update;
  delete from auth.sessions s where s.id = any (p_session_ids);
  -- Normally done by the trigger on auth.sessions already.
  update private.card_session cs set ended_at = now()
   where cs.session_id = any (p_session_ids) and cs.ended_at is null;
end;
$$;

-- For what the office does with a person's card: the locks, in the order
-- above. Check the caller's role after this: role changes lock the operator.
create function private.lock_for_card(p_operator_id uuid, p_user_id uuid, p_by uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform 1 from auth.users u where u.id in (p_user_id, p_by) order by u.id for key share;
  perform private.lock_staff_person(p_user_id);
  perform 1 from public.operator o where o.id = p_operator_id for key share;
end;
$$;

-- Cancels a card. The caller holds the person's lock.
create function private.cancel_card(p_card_id uuid, p_reason text, p_by uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_card private.staff_card;
begin
  delete from private.staff_card c where c.id = p_card_id returning * into v_card;
  if v_card.id is null then
    return;
  end if;
  perform private.end_card_sessions(array(
    select cs.session_id from private.card_session cs where cs.card_id = p_card_id and cs.ended_at is null));
  perform private.log_staff_card(v_card.operator_id, 'card_cancelled', v_card.user_id, v_card.card_number,
                                 p_reason => p_reason, p_by => p_by);
end;
$$;

-- A start code: 6 digits, valid 7 days. It clears the PIN and the counters.
-- The caller holds the person's lock and ends the card's sessions.
create function private.set_start_code(p_card_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_bytes bytea := extensions.gen_random_bytes(6);
  v_number bigint := 0;
  v_code text;
  v_expires timestamptz := now() + interval '7 days';
begin
  for i in 0 .. 5 loop
    v_number := v_number * 256 + get_byte(v_bytes, i);
  end loop;
  v_code := lpad((v_number % 1000000)::text, 6, '0');
  update private.staff_card c
     set start_code_hash = extensions.crypt(v_code, extensions.gen_salt('bf', 10)),
         start_code_expires_at = v_expires,
         start_code_tries = 0,
         pin_hash = null,
         wrong_in_a_row = 0,
         wait_until = null,
         locked_at = null
   where c.id = p_card_id;
  return jsonb_build_object('start_code', v_code, 'start_code_expires_at', v_expires);
end;
$$;

revoke execute on function
  private.card_person_ok(uuid, uuid),
  private.is_special_account(uuid),
  private.is_card_office(uuid, uuid),
  private.log_staff_card(uuid, text, uuid, text, text, uuid, text, uuid),
  private.end_card_sessions(uuid[]),
  private.lock_for_card(uuid, uuid, uuid),
  private.cancel_card(uuid, text, uuid),
  private.set_start_code(uuid)
from public;

-- -----------------------------------------------------------------------------
-- What ends a card or its sessions by itself
-- -----------------------------------------------------------------------------

-- Cards of a person who is no longer a driver there are cancelled; sessions
-- end when the card may no longer open one (a second role, a special account).
create function private.recheck_staff_cards(p_user_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  r record;
begin
  perform private.lock_staff_person(p_user_id);
  for r in
    select c.id, sr.role
      from private.staff_card c
      left join public.staff_role sr on sr.operator_id = c.operator_id and sr.user_id = c.user_id
     where c.user_id = p_user_id and sr.role is distinct from 'driver'
     order by c.id
  loop
    perform private.cancel_card(r.id, case when r.role is null then 'left' else 'role_changed' end, (select auth.uid()));
  end loop;
  perform private.end_card_sessions(array(
    select cs.session_id from private.card_session cs
     where cs.user_id = p_user_id and cs.ended_at is null
       and not private.card_person_ok(cs.operator_id, cs.user_id)));
end;
$$;

revoke execute on function private.recheck_staff_cards(uuid) from public;

create function private.staff_role_recheck_cards()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op <> 'INSERT' then
    -- The operator as strongly as staff_role_keep_owner will lock it: the log
    -- alone takes a weaker lock, and two people removed at the same time
    -- would then wait for each other.
    perform private.lock_staff_person(old.user_id);
    perform 1 from public.operator o where o.id = old.operator_id for update;
    perform private.recheck_staff_cards(old.user_id);
  end if;
  if tg_op = 'INSERT' or (tg_op = 'UPDATE' and new.user_id <> old.user_id) then
    perform private.recheck_staff_cards(new.user_id);
  end if;
  return null;
end;
$$;

-- Triggers fire in the order of their names: this one, which locks the
-- person, before staff_role_keep_owner, which locks the operator.
create trigger staff_card_recheck
  after insert or delete or update of operator_id, user_id, role on public.staff_role
  for each row execute function private.staff_role_recheck_cards();

create function private.special_account_recheck_cards()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.recheck_staff_cards(new.user_id);
  return null;
end;
$$;

create trigger recheck_staff_cards after insert or update of user_id on private.support_agent
  for each row execute function private.special_account_recheck_cards();
create trigger recheck_staff_cards after insert or update of user_id on private.review_account
  for each row execute function private.special_account_recheck_cards();
create trigger recheck_staff_cards after insert or update of user_id on private.bus_account
  for each row execute function private.special_account_recheck_cards();

-- Shared phones: the log, and the end of the sessions opened on a removed
-- phone (also when it goes with its operator).
create function private.shared_phone_events()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    perform private.log_staff_card(new.operator_id, 'phone_registered',
                                   p_phone_id => new.id, p_phone_name => new.name, p_by => new.created_by);
  else
    perform private.end_card_sessions(array(
      select cs.session_id from private.card_session cs where cs.phone_id = old.id and cs.ended_at is null));
    perform private.log_staff_card(old.operator_id, 'phone_removed',
                                   p_phone_id => old.id, p_phone_name => old.name, p_by => (select auth.uid()));
  end if;
  return null;
end;
$$;

create trigger shared_phone_events after insert or delete on public.shared_phone
  for each row execute function private.shared_phone_events();

-- A card session that Auth itself deletes (signing out) is over too.
create function private.card_session_signed_out()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update private.card_session cs set ended_at = now() where cs.session_id = old.id and cs.ended_at is null;
  return null;
end;
$$;

create trigger card_session_signed_out after delete on auth.sessions
  for each row execute function private.card_session_signed_out();

-- -----------------------------------------------------------------------------
-- A card session cannot give itself another way in
-- -----------------------------------------------------------------------------
-- Supabase Auth lets every signed-in session add or delete passkeys and set a
-- password or a phone number. While a person has a card session, and for 10
-- minutes after (a request may have been checked before the end), all of that
-- is refused for them, and adding, changing or removing a second factor. Signing in another way and
-- deleting the account go on working. Address changes are refused for
-- everyone already (private.account_address_guard).

create function private.card_session_guards(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
           select 1 from private.card_session cs
            where cs.user_id = p_user_id
              and (cs.ended_at is null or cs.ended_at > now() - interval '10 minutes'))
     -- Not while the account itself is being deleted.
     and exists (select 1 from auth.users u where u.id = p_user_id and u.deleted_at is null)
$$;

revoke execute on function private.card_session_guards(uuid) from public;

-- Passkeys: not on update, since signing in with one updates its row.
create function private.card_session_credential_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if private.card_session_guards(case when tg_op = 'DELETE' then old.user_id else new.user_id end) then
    raise exception 'Not possible while signed in with a staff card.' using errcode = '42501';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

create trigger card_session_credential_guard before insert or delete on auth.webauthn_credentials
  for each row execute function private.card_session_credential_guard();
create trigger card_session_credential_guard before insert on auth.mfa_factors
  for each row execute function private.card_session_credential_guard();

-- Second factors: also no change to one, and none removed. Signing in with one
-- only updates its times, and Auth then deletes unfinished ones by itself.
create trigger card_session_factor_change_guard before update on auth.mfa_factors
  for each row
  when (new.status is distinct from old.status or new.secret is distinct from old.secret
     or new.phone is distinct from old.phone or new.factor_type is distinct from old.factor_type)
  execute function private.card_session_credential_guard();
create trigger card_session_factor_delete_guard before delete on auth.mfa_factors
  for each row when (old.status = 'verified') execute function private.card_session_credential_guard();

create function private.card_session_account_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.deleted_at is null and private.card_session_guards(new.id) then
    raise exception 'Not possible while signed in with a staff card.' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger card_session_account_guard before update on auth.users
  for each row
  when (coalesce(new.encrypted_password, '') is distinct from coalesce(old.encrypted_password, '')
     or coalesce(new.phone, '') is distinct from coalesce(old.phone, '')
     or coalesce(new.phone_change, '') is distinct from coalesce(old.phone_change, ''))
  execute function private.card_session_account_guard();

revoke execute on function
  private.staff_role_recheck_cards(),
  private.special_account_recheck_cards(),
  private.shared_phone_events(),
  private.card_session_signed_out(),
  private.card_session_credential_guard(),
  private.card_session_account_guard()
from public;

-- -----------------------------------------------------------------------------
-- The person's own sign-in
-- -----------------------------------------------------------------------------

-- Office and Crew call this after a sign-in. Only a session of the person's
-- own counts: one that Auth still knows and that no card opened. False if
-- it does not count or the person is not staff there.
create function public.mark_own_sign_in(p_operator_id uuid)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_session text := (select auth.jwt()) ->> 'session_id';
begin
  if v_uid is null or v_session is null
     or v_session !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or not exists (select 1 from auth.sessions s where s.id = v_session::uuid and s.user_id = v_uid)
     or exists (select 1 from private.card_session cs where cs.session_id = v_session::uuid)
     or private.is_bus_account(v_uid) then
    return false;
  end if;
  update public.staff_role sr set self_signed_in_at = now()
   where sr.operator_id = p_operator_id and sr.user_id = v_uid and sr.self_signed_in_at is null;
  return exists (select 1 from public.staff_role sr where sr.operator_id = p_operator_id and sr.user_id = v_uid);
end;
$$;

comment on function public.mark_own_sign_in(uuid) is
  'The caller opened this operator in a session of their own (email code or passkey, not a staff card; server#391). Call it after every sign-in; needed once before a staff card can be made for them.';

revoke execute on function public.mark_own_sign_in(uuid) from public, anon;
grant execute on function public.mark_own_sign_in(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- Making a card and a start code (staff-card Edge Function, service role)
-- -----------------------------------------------------------------------------
-- Through the function, so that the driver is always told by email (when mail
-- is set up). p_by is the signed-in caller, checked here.

-- What the notice needs, next to the result. Never sent to the caller.
create function private.staff_card_notice(p_operator_id uuid, p_user_id uuid, p_by uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'email', (select u.email from auth.users u where u.id = p_user_id),
    'by_name', (select sp.display_name from public.staff_profile sp where sp.user_id = p_by),
    'operator_name', (select o.name from public.operator o where o.id = p_operator_id))
$$;

-- At most 10 cards and start codes a day for one person: each sends an email.
create function private.staff_card_limit(p_operator_id uuid, p_user_id uuid)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if (select count(*) from private.staff_card_event e
       where e.user_id = p_user_id and e.operator_id = p_operator_id
         and e.kind in ('card_made', 'start_code_made') and e.at > now() - interval '1 day') >= 10 then
    raise exception 'too many cards and start codes for this person today' using errcode = 'BP429';
  end if;
end;
$$;

revoke execute on function private.staff_card_notice(uuid, uuid, uuid), private.staff_card_limit(uuid, uuid) from public;

-- A new card with its first start code. The person's previous card stops.
create function public.make_staff_card(p_operator_id uuid, p_user_id uuid, p_by uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_bytes bytea := extensions.gen_random_bytes(26);
  v_secret text := '';
  v_number text;
  v_id uuid;
  v_old uuid;
begin
  perform private.lock_for_card(p_operator_id, p_user_id, p_by);
  if not private.is_card_office(p_operator_id, p_by) then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if not exists (
    select 1 from public.staff_role sr
     where sr.operator_id = p_operator_id and sr.user_id = p_user_id
       and sr.role = 'driver' and sr.self_signed_in_at is not null
  ) or private.is_special_account(p_user_id)
     or not exists (select 1 from auth.users u where u.id = p_user_id and u.deleted_at is null) then
    raise exception 'no driver here who has signed in themself' using errcode = 'BP409';
  end if;
  perform private.staff_card_limit(p_operator_id, p_user_id);

  select c.id into v_old from private.staff_card c where c.operator_id = p_operator_id and c.user_id = p_user_id;
  if v_old is not null then
    perform private.cancel_card(v_old, 'replaced', p_by);
  end if;

  -- 32 symbols: 5 bits of each random byte, 130 bits in all.
  for i in 0 .. 25 loop
    v_secret := v_secret || substr(v_alphabet, (get_byte(v_bytes, i) % 32) + 1, 1);
  end loop;
  loop
    v_bytes := extensions.gen_random_bytes(4);
    v_number := '';
    for i in 0 .. 3 loop
      v_number := v_number || substr(v_alphabet, (get_byte(v_bytes, i) % 32) + 1, 1);
    end loop;
    insert into private.staff_card (operator_id, user_id, card_number, secret_hash, created_by)
    values (p_operator_id, p_user_id, v_number, encode(extensions.digest(v_secret, 'sha256'), 'hex'), p_by)
    on conflict (operator_id, card_number) do nothing
    returning id into v_id;
    exit when v_id is not null;
  end loop;
  perform private.log_staff_card(p_operator_id, 'card_made', p_user_id, v_number, p_by => p_by);

  return jsonb_build_object(
    'card', jsonb_build_object('id', v_id, 'card_number', v_number, 'card_secret', v_secret) || private.set_start_code(v_id),
    'notice', private.staff_card_notice(p_operator_id, p_user_id, p_by));
end;
$$;

comment on function public.make_staff_card(uuid, uuid, uuid) is
  'Makes a staff card for a driver (server#391) and returns its secret and start code, once. Service role only (staff-card Edge Function); p_by must be an owner or editor.';

-- A new start code for the person's card: the old PIN stops at once.
create function public.make_staff_card_start_code(p_operator_id uuid, p_user_id uuid, p_by uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_card private.staff_card;
  v_code jsonb;
begin
  perform private.lock_for_card(p_operator_id, p_user_id, p_by);
  if not private.is_card_office(p_operator_id, p_by) then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  select * into v_card from private.staff_card c
   where c.operator_id = p_operator_id and c.user_id = p_user_id for update;
  if v_card.id is null then
    raise exception 'no card' using errcode = 'BP409';
  end if;
  perform private.staff_card_limit(p_operator_id, p_user_id);
  v_code := private.set_start_code(v_card.id);
  perform private.end_card_sessions(array(
    select cs.session_id from private.card_session cs where cs.card_id = v_card.id and cs.ended_at is null));
  perform private.log_staff_card(p_operator_id, 'start_code_made', p_user_id, v_card.card_number, p_by => p_by);
  return jsonb_build_object(
    'card', jsonb_build_object('id', v_card.id, 'card_number', v_card.card_number) || v_code,
    'notice', private.staff_card_notice(p_operator_id, p_user_id, p_by));
end;
$$;

comment on function public.make_staff_card_start_code(uuid, uuid, uuid) is
  'A new start code for a driver''s staff card (server#391): deletes the PIN, lifts a lock and ends the card''s sessions. Service role only (staff-card Edge Function); p_by must be an owner or editor.';

revoke execute on function public.make_staff_card(uuid, uuid, uuid), public.make_staff_card_start_code(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.make_staff_card(uuid, uuid, uuid), public.make_staff_card_start_code(uuid, uuid, uuid)
  to service_role;

-- -----------------------------------------------------------------------------
-- Office: cancel, list, log
-- -----------------------------------------------------------------------------

create function public.cancel_staff_card(p_operator_id uuid, p_user_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  perform private.lock_for_card(p_operator_id, p_user_id, (select auth.uid()));
  if not private.is_card_office(p_operator_id, (select auth.uid())) then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  select c.id into v_id from private.staff_card c where c.operator_id = p_operator_id and c.user_id = p_user_id;
  if v_id is null then
    return jsonb_build_object('status', 'none');
  end if;
  perform private.cancel_card(v_id, 'cancelled', (select auth.uid()));
  return jsonb_build_object('status', 'cancelled');
end;
$$;

comment on function public.cancel_staff_card(uuid, uuid) is
  'Cancels a driver''s staff card and ends its sessions (server#391). Owners and editors (not support).';

-- The operator's drivers with the state of their card. can_make says whether
-- the driver has signed in themself; a role elsewhere shows nowhere.
create function public.list_staff_cards(p_operator_id uuid)
returns table (
  user_id uuid,
  can_make boolean,
  state text,
  card_number text,
  made_at timestamptz,
  start_code_expires_at timestamptz,
  wait_until timestamptz,
  last_used_at timestamptz,
  wrong_pins_30_days integer
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.is_card_office(p_operator_id, (select auth.uid())) then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  return query
  select sr.user_id,
         sr.self_signed_in_at is not null and not private.is_special_account(sr.user_id),
         case
           when c.id is null then 'none'
           when c.locked_at is not null then 'locked'
           when c.pin_hash is null and c.start_code_hash is not null
                and c.start_code_expires_at > now() and c.start_code_tries < 5 then 'not_used_yet'
           when c.pin_hash is null then 'start_code_ended'
           when c.wait_until > now() then 'waiting'
           else 'active'
         end,
         c.card_number,
         c.created_at,
         case when c.pin_hash is null then c.start_code_expires_at end,
         case when c.wait_until > now() then c.wait_until end,
         c.last_used_at,
         (select count(*)::integer from private.staff_card_event e
           where e.user_id = sr.user_id and e.operator_id = p_operator_id
             and e.kind = 'wrong_pin' and e.at > now() - interval '30 days')
    from public.staff_role sr
    left join private.staff_card c on c.operator_id = sr.operator_id and c.user_id = sr.user_id
   where sr.operator_id = p_operator_id and sr.role = 'driver'
     and not exists (select 1 from private.bus_account b where b.user_id = sr.user_id)
   order by sr.created_at, sr.user_id;
end;
$$;

comment on function public.list_staff_cards(uuid) is
  'The operator''s drivers and the state of their staff card (server#391): none, not_used_yet, start_code_ended, active, waiting or locked. Owners and editors (not support).';

-- Newest first. Owners and editors see their operator's entries, a driver
-- their own.
create function public.staff_card_log(
  p_operator_id uuid,
  p_user_id uuid default null,
  p_before bigint default null,
  p_limit integer default 100
)
returns table (
  id bigint,
  at timestamptz,
  kind text,
  reason text,
  user_id uuid,
  card_number text,
  phone_id uuid,
  phone_name text,
  by_user_id uuid,
  by_name text,
  by_support boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_user uuid := p_user_id;
begin
  if p_operator_id is null then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if not private.is_card_office(p_operator_id, v_uid) then
    if not private.staff_has_role(p_operator_id, '{driver}') or coalesce(p_user_id, v_uid) <> v_uid then
      raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
    end if;
    v_user := v_uid;
  end if;
  return query
  select e.id, e.at, e.kind, e.reason, e.user_id, e.card_number, e.phone_id, e.phone_name,
         e.by_user_id, e.by_name, e.by_support
    from private.staff_card_event e
   where e.operator_id = p_operator_id
     and (v_user is null or e.user_id = v_user)
     and (p_before is null or e.id < p_before)
   order by e.id desc
   limit least(greatest(coalesce(p_limit, 100), 1), 200);
end;
$$;

comment on function public.staff_card_log(uuid, uuid, bigint, integer) is
  'Log of staff cards and shared phones (server#391), newest first, at most 200 at a time (p_before: the last id seen). Owners and editors (not support): the operator''s; drivers: their own.';

revoke execute on function
  public.cancel_staff_card(uuid, uuid), public.list_staff_cards(uuid), public.staff_card_log(uuid, uuid, bigint, integer)
from public, anon;
grant execute on function
  public.cancel_staff_card(uuid, uuid), public.list_staff_cards(uuid), public.staff_card_log(uuid, uuid, bigint, integer)
to authenticated;

-- -----------------------------------------------------------------------------
-- Every hour: sessions past their time, old rows, the log
-- -----------------------------------------------------------------------------

create function private.purge_staff_cards()
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform private.end_card_sessions(array(
    select cs.session_id from private.card_session cs
     where cs.ended_at is null
       and (cs.expires_at <= now() or not exists (select 1 from auth.sessions s where s.id = cs.session_id))));
  delete from private.card_session cs
   where cs.ended_at < now() - interval '24 hours'
     and not exists (select 1 from auth.sessions s where s.id = cs.session_id);
  delete from private.staff_card_event e
   where e.at < now() - interval '1 year'
      or (e.at < now() - interval '30 days' and e.kind in ('wrong_pin', 'wrong_start_code', 'waiting', 'locked'));
end;
$$;

revoke execute on function private.purge_staff_cards() from public;

select cron.schedule('buspilot-purge-staff-cards', '57 * * * *', 'select private.purge_staff_cards()');
