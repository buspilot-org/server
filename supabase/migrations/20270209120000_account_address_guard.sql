-- Staff accounts are looked up by email address (add_staff_by_email), so an
-- address must only ever belong to an account made for it, by an invitation or
-- a sign-up. Supabase Auth's updateUser can put another address on an existing
-- account, and with email confirmation off it does not check it properly. No
-- app uses that: rider devices sign in anonymously and stay anonymous, and a
-- staff address is changed by the team (Auth's admin API writes the address
-- directly and keeps working).
--
-- 1. The database refuses both changes, whatever Auth is set to.
-- 2. The access token hook refuses a session that began anonymously and no
--    longer is. The rest of the function is unchanged (20261208100000).

create function private.account_address_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- Auth's soft delete writes hashes into these columns.
  if new.deleted_at is not null then
    return new;
  end if;

  if old.is_anonymous and (
    not coalesce(new.is_anonymous, false)
    or coalesce(new.email, '') <> '' or coalesce(new.phone, '') <> ''
    or coalesce(new.email_change, '') <> '' or coalesce(new.phone_change, '') <> ''
    or coalesce(new.encrypted_password, '') <> ''
  ) then
    raise exception 'An anonymous account cannot get an address or a password.'
      using errcode = '42501';
  end if;

  -- Asking for another address, and completing a change asked for before this
  -- migration.
  if (coalesce(new.email_change, '') <> '' and new.email_change is distinct from old.email_change)
    or (coalesce(old.email_change, '') <> '' and new.email is distinct from old.email and new.email = old.email_change) then
    raise exception 'An account cannot change its own address.'
      using errcode = '42501';
  end if;

  return new;
end
$$;
revoke execute on function private.account_address_guard() from public;

-- No WHEN clause or column list: Postgres would then refuse a later Auth
-- migration that changes the type of a column named in it.
create trigger account_address_guard
  before update on auth.users
  for each row execute function private.account_address_guard();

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

  return jsonb_build_object('claims', event -> 'claims');
end
$$;
