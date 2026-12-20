-- Self-service sign-up: a new user creates their own operator (server#259).
--
-- Until now the Buspilot team created every operator. With sign-up on, a
-- person without an account gets one from the sign-up-account Edge Function,
-- signs in to Office with the usual email code, and creates an operator
-- through the create-operator Edge Function, which calls
-- create_operator_for_signup() below. Both functions check a Turnstile token
-- first (when TURNSTILE_SECRET_KEY is set) and are the only callers: the
-- functions here are for the service role.
--
-- * private.signup_setting: one row. enabled false (default): both steps
--   refuse, so self-hosted installations stay as they were unless they opt
--   in. plan: the plan of a new operator ('demo', everything, by default;
--   the hosted service sets 'free' when billing starts). Daily caps for new
--   accounts and new operators over the whole installation.
-- * private.operator_signup: one row per operator made this way, and the one
--   place the rest reads: one operator per person (also after it is deleted
--   or the person leaves it), the review queue (review_reason set, reviewed_at
--   null) and the referral code for the referral module, which reads
--   referral_code here when it is installed.
-- * private.signup_account_log: when sign-up-account created (or tried to
--   create) an account, for its rate limit.
--
-- The access token hook is not relaxed (server#195): sign-up-account creates
-- the account already confirmed (invite-staff confirms right after inviting,
-- bus-screen-sign-in creates confirmed accounts), so the person's first email
-- code goes through the normal sign-in path. An address that already has an
-- unconfirmed account without a password, a role or anything else (made by an
-- earlier code request) is confirmed for the same reason
-- (signup_unconfirmed_account). A confirmed account proves
-- nothing about the address; the email code at sign-in does, and password
-- sign-ins stay refused, so every non-anonymous session that reaches
-- create-operator came from an email code (or is an app review account, which
-- is staff already and refused below).

-- -----------------------------------------------------------------------------
-- Settings
-- -----------------------------------------------------------------------------

create table private.signup_setting (
  id boolean primary key default true check (id),
  enabled boolean not null default false,
  plan text not null default 'demo' references public.plan (key) on update cascade,
  -- Over the whole installation, per rolling 24 hours.
  max_accounts_per_day integer not null default 100 check (max_accounts_per_day >= 0),
  max_operators_per_day integer not null default 20 check (max_operators_per_day >= 0),
  updated_at timestamptz not null default now()
);

comment on table private.signup_setting is
  'One row (server#259). enabled false (default): self-service sign-up is off. plan: the plan of a new operator. Caps per rolling 24 hours for the whole installation. Changed by SQL as the operator of the service.';

revoke all on private.signup_setting from public, anon, authenticated;

create trigger set_updated_at before update on private.signup_setting
  for each row execute function private.set_updated_at();

insert into private.signup_setting (id) values (true);

-- -----------------------------------------------------------------------------
-- Sign-ups
-- -----------------------------------------------------------------------------

create table private.operator_signup (
  -- Unique: one operator per person. Kept when the operator is deleted or
  -- the person leaves it.
  user_id uuid primary key references auth.users (id) on delete cascade,
  operator_id uuid unique references public.operator (id) on delete set null,
  -- Domain of the address at sign-up, for the review queue (no full address).
  email_domain text not null,
  -- As entered; the referral module checks it.
  referral_code text check (referral_code ~ '^[A-Za-z0-9-]{1,32}$'),
  -- Why the team should look at it (null: nothing unusual).
  review_reason text check (review_reason in ('same_email_domain')),
  reviewed_at timestamptz,
  created_at timestamptz not null default now()
);

comment on table private.operator_signup is
  'Operators made by self-service sign-up (server#259): one per person, the team''s review queue (review_reason set, reviewed_at null) and the referral code for the referral module. Service role only.';

create index operator_signup_created_at on private.operator_signup (created_at);
create index operator_signup_email_domain on private.operator_signup (email_domain);
create index operator_signup_review on private.operator_signup (created_at)
  where review_reason is not null and reviewed_at is null;

alter table private.operator_signup enable row level security;
revoke all on private.operator_signup from public, anon, authenticated;

create table private.signup_account_log (
  created_at timestamptz not null default now()
);

create index signup_account_log_created_at on private.signup_account_log (created_at);

alter table private.signup_account_log enable row level security;
revoke all on private.signup_account_log from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Is sign-up on? (Office shows the sign-up page only then)
-- -----------------------------------------------------------------------------

create function public.signup_open()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select s.enabled from private.signup_setting s), false)
$$;

comment on function public.signup_open() is
  'True when self-service sign-up is on (server#259). For Office, to show or hide the sign-up page.';

-- -----------------------------------------------------------------------------
-- Step 1: may sign-up-account create an account now?
-- -----------------------------------------------------------------------------

-- Raises BP403 when sign-up is off and BP429 over the daily cap; otherwise
-- counts the request. Called for every valid request, whether the address
-- has an account or not, so the count does not show which.
create function public.claim_signup_account()
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_setting private.signup_setting;
begin
  select * into v_setting from private.signup_setting;
  if not coalesce(v_setting.enabled, false) then
    raise exception 'sign-up is off' using errcode = 'BP403';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('signup-account', 0));
  delete from private.signup_account_log where created_at < now() - interval '1 day';
  if (select count(*) from private.signup_account_log) >= v_setting.max_accounts_per_day then
    raise exception 'too many sign-ups today' using errcode = 'BP429';
  end if;
  insert into private.signup_account_log default values;
end;
$$;

comment on function public.claim_signup_account() is
  'Service role only (sign-up-account Edge Function, server#259): BP403 when sign-up is off, BP429 over the daily cap, else counts one request.';

-- The id of the account with this address when it is unconfirmed and has
-- nothing yet (no password, no staff role, not anonymous, not an app review
-- or bus screen account), so sign-up-account can confirm it; else null.
-- Such an account comes from an earlier code request for an unknown address
-- (Auth's sign-up path, server#194); unconfirmed, it could not get a code.
create function public.signup_unconfirmed_account(p_email text)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select u.id
    from auth.users u
   where lower(u.email) = lower(btrim(p_email))
     and u.email_confirmed_at is null
     and not u.is_anonymous
     and u.deleted_at is null
     and coalesce(u.encrypted_password, '') = ''
     and not exists (select 1 from public.staff_role sr where sr.user_id = u.id)
     and not exists (select 1 from private.review_account ra where ra.user_id = u.id)
     and not exists (select 1 from private.bus_account b where b.user_id = u.id)
   order by u.created_at
   limit 1
$$;

comment on function public.signup_unconfirmed_account(text) is
  'Service role only (sign-up-account, server#259): the unconfirmed, otherwise unused account with this address, to confirm it; else null.';

-- -----------------------------------------------------------------------------
-- Step 2: create the operator
-- -----------------------------------------------------------------------------

-- op- and random letters, never from the name: a sign-up should not take a
-- company's name as its address (a slug stays reserved after the operator
-- is deleted, since printed codes may point to it). The team sets a name
-- slug after review if the operator wants one.
create function private.signup_slug()
returns text
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_slug text;
begin
  loop
    v_slug := 'op-' || left(replace(gen_random_uuid()::text, '-', ''), 10);
    if not exists (select 1 from public.operator o where o.slug = v_slug)
      and not exists (select 1 from public.operator_slug_history h where h.slug = v_slug) then
      return v_slug;
    end if;
  end loop;
end;
$$;

-- Addresses at these domains belong to many unrelated people, so a second
-- sign-up there is not unusual.
create function private.shared_email_domain(p_domain text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_domain in (
    'gmail.com', 'googlemail.com', 'icloud.com', 'me.com', 'mac.com',
    'outlook.com', 'outlook.jp', 'hotmail.com', 'hotmail.co.jp', 'live.jp', 'live.com',
    'yahoo.co.jp', 'yahoo.com', 'ymail.ne.jp', 'proton.me', 'protonmail.com',
    'docomo.ne.jp', 'ezweb.ne.jp', 'au.com', 'softbank.ne.jp', 'i.softbank.jp',
    'ybb.ne.jp', 'nifty.com', 'biglobe.ne.jp', 'ocn.ne.jp', 'so-net.ne.jp'
  )
$$;

create function public.create_operator_for_signup(
  p_user_id uuid,
  p_name text,
  p_languages text[],
  p_timezone text,
  p_referral_code text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_setting private.signup_setting;
  v_email text;
  v_domain text;
  v_name text := btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g'));
  v_referral text := nullif(btrim(coalesce(p_referral_code, '')), '');
  v_languages text[];
  v_operator uuid;
  v_slug text;
  v_reason text;
begin
  select * into v_setting from private.signup_setting;
  if not coalesce(v_setting.enabled, false) then
    raise exception 'sign-up is off' using errcode = 'BP403';
  end if;

  select u.email into v_email
    from auth.users u
   where u.id = p_user_id
     and not u.is_anonymous
     and u.deleted_at is null
     and u.email_confirmed_at is not null;
  if v_email is null then
    raise exception 'not a signed-in account with a confirmed email' using errcode = 'BP401';
  end if;

  -- Input, before any lock.
  if char_length(v_name) not between 1 and 100 or v_name ~ '[[:cntrl:]]' then
    raise exception 'name must be 1-100 characters without control characters'
      using errcode = 'invalid_parameter_value', hint = 'name';
  end if;
  select array_agg(l order by ord) into v_languages
    from (select distinct on (l) l, ord from unnest(p_languages) with ordinality x(l, ord) order by l, ord) d;
  if v_languages is null
     or cardinality(v_languages) <> cardinality(p_languages)
     or not v_languages <@ array['ja', 'en'] then
    raise exception 'languages must be ja and/or en, each once' using errcode = 'invalid_parameter_value', hint = 'languages';
  end if;
  if p_timezone is null or not exists (select 1 from pg_catalog.pg_timezone_names t where t.name = p_timezone) then
    raise exception 'unknown time zone' using errcode = 'invalid_parameter_value', hint = 'timezone';
  end if;
  if v_referral is not null and v_referral !~ '^[A-Za-z0-9-]{1,32}$' then
    raise exception 'referral code must be 1-32 letters, digits or hyphens'
      using errcode = 'invalid_parameter_value', hint = 'referral_code';
  end if;

  -- One lock for all sign-ups, so the counts and the one-per-person rule are exact.
  perform pg_advisory_xact_lock(hashtextextended('signup-operator', 0));
  perform private.lock_staff_person(p_user_id);

  if exists (select 1 from public.staff_role sr where sr.user_id = p_user_id)
     or exists (select 1 from private.operator_signup s where s.user_id = p_user_id) then
    raise exception 'already has an operator' using errcode = 'BP409';
  end if;
  if (select count(*) from private.operator_signup s where s.created_at > now() - interval '1 day')
       >= v_setting.max_operators_per_day then
    raise exception 'too many sign-ups today' using errcode = 'BP429';
  end if;

  v_domain := lower(split_part(v_email, '@', 2));
  if not private.shared_email_domain(v_domain)
     and exists (select 1 from private.operator_signup s where s.email_domain = v_domain) then
    v_reason := 'same_email_domain';
  end if;

  v_slug := private.signup_slug();
  insert into public.operator (slug, name, timezone, languages, plan)
  values (
    v_slug,
    (select jsonb_object_agg(l, v_name) from unnest(v_languages) l),
    p_timezone,
    v_languages,
    v_setting.plan
  )
  returning id into v_operator;

  insert into public.staff_role (operator_id, user_id, role)
  values (v_operator, p_user_id, 'owner');

  insert into private.operator_signup (user_id, operator_id, email_domain, referral_code, review_reason)
  values (p_user_id, v_operator, v_domain, v_referral, v_reason);

  return jsonb_build_object('operator_id', v_operator, 'slug', v_slug);
end;
$$;

comment on function public.create_operator_for_signup(uuid, text, text[], text, text) is
  'Service role only (create-operator Edge Function, server#259): creates an operator with p_user_id as its owner. BP403 sign-up off, BP409 the person is staff somewhere or signed up before, BP429 over the daily cap, 22023 invalid input (hint names the field), BP401 not a confirmed, non-anonymous account; 42501 an account that may not own an operator (app review, bus screen).';

-- -----------------------------------------------------------------------------
-- Privileges
-- -----------------------------------------------------------------------------

revoke execute on function public.signup_open() from public;
grant execute on function public.signup_open() to anon, authenticated, service_role;

revoke execute on function public.claim_signup_account() from public, anon, authenticated;
grant execute on function public.claim_signup_account() to service_role;

revoke execute on function public.signup_unconfirmed_account(text) from public, anon, authenticated;
grant execute on function public.signup_unconfirmed_account(text) to service_role;

revoke execute on function public.create_operator_for_signup(uuid, text, text[], text, text)
  from public, anon, authenticated;
grant execute on function public.create_operator_for_signup(uuid, text, text[], text, text) to service_role;

revoke execute on function private.signup_slug() from public;
revoke execute on function private.shared_email_domain(text) from public;
