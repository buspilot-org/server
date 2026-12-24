-- Shared phones (server#390): the phones an operator set up for several
-- drivers. Staff cards (buspilot-org/vehicle-app#24) will work only on these.
--
-- Until now "shared" was a setting on the phone, and the operator's setup
-- code is the same for every phone and holds no secret. Now Office makes a
-- one-time code per phone (issue_shared_phone_code); the phone exchanges it,
-- without a session, for a secret of its own (register-shared-phone Edge
-- Function, register_shared_phone). The server keeps only hashes.
--
-- A registered phone alone opens nothing: no session, no data. It will be one
-- of the three things a staff card sign-in needs (phone, card, PIN).

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------

create table public.shared_phone (
  -- The ID of the code it was registered with, so Office can tell when the
  -- phone in front of the person is registered.
  id uuid primary key,
  operator_id uuid not null references public.operator (id) on delete cascade,
  -- Same rule as private.is_display_name.
  name text not null check (
    name = btrim(name) and char_length(name) between 1 and 60 and name !~ '[[:cntrl:]]'
  ),
  -- Who made its code.
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  -- The last sign-in with a staff card on it.
  last_used_at timestamptz
);

create index shared_phone_operator_id_idx on public.shared_phone (operator_id);
create index shared_phone_created_by_idx on public.shared_phone (created_by) where created_by is not null;

comment on table public.shared_phone is
  'Phones an operator registered for several drivers (server#390). Staff cards work only on these. Owners and editors see them in Office; written only through functions.';

alter table public.shared_phone enable row level security;

create policy "editors read shared phones" on public.shared_phone
  for select to authenticated
  using (private.can_edit(operator_id));

revoke all on public.shared_phone from anon, authenticated;
grant select on public.shared_phone to authenticated;

-- Support's writes are logged, as on every table with operator data
-- (20270108100000_support_access.sql).
create trigger z_support_change after insert or update or delete on public.shared_phone
  for each row execute function private.log_support_change('id');

-- The hash of each phone's secret, apart from the table Office reads.
create table private.shared_phone_secret (
  phone_id uuid primary key references public.shared_phone (id) on delete cascade,
  secret_hash text not null unique
);

-- One-time codes for phones not registered yet, stored hashed.
create table private.shared_phone_code (
  id uuid primary key default gen_random_uuid(),
  code_hash text not null unique,
  operator_id uuid not null references public.operator (id) on delete cascade,
  name text not null,
  created_by uuid references auth.users (id) on delete set null,
  expires_at timestamptz not null
);

create index shared_phone_code_operator_id_idx on private.shared_phone_code (operator_id);
create index shared_phone_code_created_by_idx on private.shared_phone_code (created_by) where created_by is not null;

revoke all on private.shared_phone_secret, private.shared_phone_code from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Office: a code for a phone, remove a phone
-- -----------------------------------------------------------------------------

-- Any case, with or without spaces and dashes.
create function private.shared_phone_code_hash(p_code text)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(extensions.digest(upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g')), 'sha256'), 'hex')
$$;

revoke execute on function private.shared_phone_code_hash(text) from public;

-- A one-time code (12 letters and digits, shown as XXXX-XXXX-XXXX) for one
-- shared phone, valid for 30 minutes. Several can be open at once, for
-- setting up several phones. Owners and editors.
create function public.issue_shared_phone_code(p_operator_id uuid, p_name text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_max_open constant integer := 50;
  c_max_phones constant integer := 1000;
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_bytes bytea := extensions.gen_random_bytes(12);
  v_name text := private.clean_display_name(p_name);
  v_code text := '';
  v_id uuid;
  v_expires timestamptz := now() + interval '30 minutes';
begin
  -- Real owners and editors only: a phone registered with support access
  -- would outlive the support grant (removing is open to support too).
  if p_operator_id is null or not private.staff_has_role(p_operator_id, '{owner,editor}') then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if v_name is null or not private.is_display_name(v_name) then
    raise exception 'phone name must be 1-60 characters without control characters'
      using errcode = 'invalid_parameter_value';
  end if;

  delete from private.shared_phone_code c where c.expires_at <= now();

  -- One at a time per operator, so the counts below hold.
  perform pg_advisory_xact_lock(hashtextextended('shared_phone:' || p_operator_id::text, 0));
  if (select count(*) from private.shared_phone_code c where c.operator_id = p_operator_id) >= c_max_open then
    raise exception 'limit exceeded: open phone codes per operator (at most %)', c_max_open
      using errcode = 'program_limit_exceeded', hint = 'limit:shared_phone_codes_per_operator:' || c_max_open;
  end if;
  -- Open codes count too: each can become a phone.
  if (select count(*) from public.shared_phone p where p.operator_id = p_operator_id)
     + (select count(*) from private.shared_phone_code c where c.operator_id = p_operator_id) >= c_max_phones then
    raise exception 'limit exceeded: shared phones per operator (at most %)', c_max_phones
      using errcode = 'program_limit_exceeded', hint = 'limit:shared_phones_per_operator:' || c_max_phones;
  end if;

  -- 32 symbols: 5 bits of each random byte, 60 bits in all.
  for i in 0 .. 11 loop
    v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, i) % 32) + 1, 1);
  end loop;
  insert into private.shared_phone_code (code_hash, operator_id, name, created_by, expires_at)
  values (private.shared_phone_code_hash(v_code), p_operator_id, v_name, (select auth.uid()), v_expires)
  returning id into v_id;

  return jsonb_build_object(
    'id', v_id,
    'code', substr(v_code, 1, 4) || '-' || substr(v_code, 5, 4) || '-' || substr(v_code, 9, 4),
    'expires_at', v_expires
  );
end;
$$;

comment on function public.issue_shared_phone_code(uuid, text) is
  'A one-time code to register one shared phone (server#390), valid 30 minutes. The phone appears in shared_phone with the returned id once it is registered. Owners and editors (not support).';

revoke execute on function public.issue_shared_phone_code(uuid, text) from public, anon;
grant execute on function public.issue_shared_phone_code(uuid, text) to authenticated;

-- Takes a phone off the list, or an open code that no phone has used yet.
-- Its secret stops working at once. Owners and editors, support too.
create function public.remove_shared_phone(p_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_operator uuid;
  v_code boolean;
begin
  -- The code first, and locked: a phone that is using it right now is
  -- registered (and found below) or finds no code.
  select c.operator_id into v_operator from private.shared_phone_code c where c.id = p_id for update;
  v_code := found;
  if not v_code then
    select p.operator_id into v_operator from public.shared_phone p where p.id = p_id for update;
  end if;
  if v_operator is null or not private.can_edit(v_operator) then
    raise exception 'phone not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if v_code then
    delete from private.shared_phone_code c where c.id = p_id;
    -- The codes' table has no support log trigger (it would name a private
    -- table), so support cancelling a code is logged here.
    if private.is_support_agent() then
      insert into public.support_change (operator_id, user_id, table_name, action, row_id)
      values (v_operator, (select auth.uid()), 'shared_phone', 'delete', p_id::text);
    end if;
  else
    delete from public.shared_phone p where p.id = p_id;
  end if;
  return jsonb_build_object('status', 'removed');
end;
$$;

comment on function public.remove_shared_phone(uuid) is
  'Removes a shared phone, or cancels a code no phone has used yet (server#390); its secret stops working at once. Owners and editors.';

revoke execute on function public.remove_shared_phone(uuid) from public, anon;
grant execute on function public.remove_shared_phone(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- The register-shared-phone Edge Function (service role only)
-- -----------------------------------------------------------------------------

-- Takes a code (once) and registers the phone: its ID, name, operator and
-- its secret, which is returned only here. Null if the code is unknown,
-- used or expired, or if the person who made it is no longer an owner or
-- editor of the operator.
create function public.register_shared_phone(p_code text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_code private.shared_phone_code;
  v_secret text := encode(extensions.gen_random_bytes(32), 'hex');
begin
  delete from private.shared_phone_code c
   where c.code_hash = private.shared_phone_code_hash(p_code)
  returning * into v_code;
  if v_code.id is null or v_code.expires_at <= now() then
    return null;
  end if;
  if not exists (
    select 1 from public.staff_role sr
     where sr.operator_id = v_code.operator_id and sr.user_id = v_code.created_by
       and sr.role in ('owner', 'editor')
  ) then
    return null;
  end if;
  insert into public.shared_phone (id, operator_id, name, created_by)
  values (v_code.id, v_code.operator_id, v_code.name, v_code.created_by);
  insert into private.shared_phone_secret (phone_id, secret_hash)
  values (v_code.id, encode(extensions.digest(v_secret, 'sha256'), 'hex'));
  return jsonb_build_object(
    'phone_id', v_code.id,
    'phone_secret', v_secret,
    'name', v_code.name,
    'operator_id', v_code.operator_id
  );
end;
$$;

comment on function public.register_shared_phone(text) is
  'Registers a shared phone with its one-time code (server#390) and returns the phone''s secret, once; null for an unknown, used or expired code. Service role only (register-shared-phone Edge Function).';

revoke execute on function public.register_shared_phone(text) from public, anon, authenticated;
grant execute on function public.register_shared_phone(text) to service_role;

-- -----------------------------------------------------------------------------
-- Expired codes: removed every hour (they hold a phone's name and who made them)
-- -----------------------------------------------------------------------------

create function private.purge_shared_phone_codes()
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  delete from private.shared_phone_code c where c.expires_at <= now()
$$;

revoke execute on function private.purge_shared_phone_codes() from public;

select cron.schedule('buspilot-purge-shared-phone-codes', '53 * * * *', 'select private.purge_shared_phone_codes()');
