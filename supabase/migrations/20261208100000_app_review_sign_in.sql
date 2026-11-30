-- Sign-in for app store reviewers (#64).
--
-- Staff sign in with a one-time code sent by email, which a Google Play
-- reviewer cannot receive. The reviewer instead signs in to the crew app with
-- an email address and a password, and only an account listed in
-- private.review_account may do that:
--
-- - The custom access token hook (public.custom_access_token_hook, enabled in
--   config.toml) refuses every token from a password sign-in unless the user
--   is a review account. Without a row in private.review_account, nobody can
--   sign in with a password, even an account that set one for itself. So on
--   a project without review accounts (production, self-hosted) password
--   sign-in is off.
-- - A review account is only ever a driver of one operator (a demo operator):
--   triggers refuse any other staff role for it, and the hook checks it again
--   (which also covers two concurrent transactions that each pass a trigger).
-- - A review account signs in only with its password: the hook refuses its
--   email codes and magic links, so whoever can read its mailbox cannot sign
--   in as it.
-- - The hook runs where Supabase Auth is told to run it: config.toml
--   ([auth.hook.custom_access_token]) for the local stack and hosted projects
--   in [remotes]; GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_ENABLED/_URI on a
--   self-hosted Auth server. Without the hook, this migration changes nothing.
-- - Review accounts are added only by supabase/scripts/play-review-account.sql
--   on the demo project. The password is set in the Supabase dashboard and
--   never stored in a repository.

create table private.review_account (
  user_id uuid primary key references auth.users (id) on delete cascade,
  operator_id uuid not null references public.operator (id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table private.review_account enable row level security;
revoke all on private.review_account from public, anon, authenticated;

comment on table private.review_account is
  'Accounts of app store reviewers (#64): the only accounts that may sign in with a password. Each is a driver of one operator and nothing else. Added by supabase/scripts/play-review-account.sql on the demo project only.';

-- True when the review account's staff roles are all "driver" at its own
-- operator (or it has none yet).
create function private.review_account_roles_ok(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from private.review_account ra
     where ra.user_id = p_user_id
       and not exists (
         select 1
           from public.staff_role sr
          where sr.user_id = p_user_id
            and (sr.role <> 'driver' or sr.operator_id <> ra.operator_id)
       )
  )
$$;

-- A review account gets no staff role but "driver" at its own operator.
create function private.staff_role_review_account_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1
      from private.review_account ra
     where ra.user_id = new.user_id
       and (new.role <> 'driver' or new.operator_id <> ra.operator_id)
  ) then
    raise exception 'an app review account can only be a driver of its own operator'
      using errcode = '42501';
  end if;
  return new;
end
$$;

create trigger staff_role_review_account_check
  before insert or update of operator_id, user_id, role on public.staff_role
  for each row execute function private.staff_role_review_account_check();

-- Only an existing staff member of nowhere else may become a review account:
-- not an anonymous (rider) user, no roles but "driver" at the operator.
create function private.review_account_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from auth.users u where u.id = new.user_id and u.is_anonymous) then
    raise exception 'an anonymous user cannot be an app review account'
      using errcode = '42501';
  end if;
  if exists (
    select 1
      from public.staff_role sr
     where sr.user_id = new.user_id
       and (sr.role <> 'driver' or sr.operator_id <> new.operator_id)
  ) then
    raise exception 'an app review account can only be a driver of its own operator'
      using errcode = '42501';
  end if;
  return new;
end
$$;

create trigger review_account_check
  before insert or update on private.review_account
  for each row execute function private.review_account_check();

revoke execute on all functions in schema private from public;

-- Custom access token hook: runs whenever Supabase Auth issues an access
-- token (sign-in and refresh). It refuses tokens of a password sign-in
-- (authentication_method "password", or "password" in the session's amr on
-- refresh) unless the user is a review account that is still only a driver
-- of its operator, and refuses a review account's tokens of any other
-- sign-in. Everything else passes unchanged: email codes, magic links,
-- anonymous rider sign-ins.
--
-- Keep it small and free of errors: if it fails, nobody can sign in.
create function public.custom_access_token_hook(event jsonb)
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

comment on function public.custom_access_token_hook(jsonb) is
  'Supabase Auth custom access token hook (#64): refuses password sign-ins except for app review accounts (private.review_account). Only supabase_auth_admin may run it.';

revoke execute on function public.custom_access_token_hook(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.custom_access_token_hook(jsonb) to supabase_auth_admin;
