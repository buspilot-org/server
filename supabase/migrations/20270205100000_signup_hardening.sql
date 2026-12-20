-- Self-service sign-up hardening (server#307, follow-up to server#259).
--
-- 1. A cap per client address on sign-up-account, besides the cap for the
--    whole installation. The Edge Function passes the address only when
--    SIGNUP_CLIENT_IP_HEADER names a header a trusted proxy sets; the
--    database keeps an HMAC of it (key in private.signup_setting), never the
--    address, and only for a day.
-- 2. One operator per person, not per address spelling: a normalised
--    address (lower case, no +tag; Gmail without dots, googlemail.com as
--    gmail.com) is kept as an HMAC in private.operator_signup. A repeat is
--    flagged for review (review_reason 'same_person'), not refused.

alter table private.signup_setting
  add column max_accounts_per_client_per_day integer not null default 5
    check (max_accounts_per_client_per_day >= 0),
  add column hash_key bytea not null default extensions.gen_random_bytes(32);

comment on column private.signup_setting.max_accounts_per_client_per_day is
  'sign-up-account requests per client address per rolling 24 hours (server#307); only when the Edge Function knows the address (SIGNUP_CLIENT_IP_HEADER).';
comment on column private.signup_setting.hash_key is
  'Key for the HMACs of client addresses and normalised email addresses (server#307). Changing it starts the per-client counts and the same-person check afresh.';

alter table private.signup_account_log add column client_hash bytea;
create index signup_account_log_client on private.signup_account_log (client_hash, created_at)
  where client_hash is not null;

alter table private.operator_signup add column person_hash bytea;
create index operator_signup_person on private.operator_signup (person_hash);
alter table private.operator_signup drop constraint operator_signup_review_reason_check;
alter table private.operator_signup add constraint operator_signup_review_reason_check
  check (review_reason in ('same_email_domain', 'same_person'));

-- The mailbox an address reaches, as far as the spelling shows.
create function private.signup_normalized_email(p_email text)
returns text
language sql
immutable
set search_path = ''
as $$
  with a as (
    select lower(btrim(split_part(p_email, '@', 1))) as local,
           lower(btrim(split_part(p_email, '@', 2))) as domain
  ), b as (
    select split_part(local, '+', 1) as local,
           case when domain = 'googlemail.com' then 'gmail.com' else domain end as domain
      from a
  )
  select case when domain = 'gmail.com' then replace(local, '.', '') else local end || '@' || domain
    from b
$$;

create function private.signup_hash(p_value text)
returns bytea
language sql
stable
security definer
set search_path = ''
as $$
  select extensions.hmac(convert_to(p_value, 'UTF8'), s.hash_key, 'sha256')
    from private.signup_setting s
$$;

create function private.signup_person_hash(p_email text)
returns bytea
language sql
stable
set search_path = ''
as $$
  select private.signup_hash(private.signup_normalized_email(p_email))
$$;

-- Existing sign-ups.
update private.operator_signup s
   set person_hash = private.signup_person_hash(u.email)
  from auth.users u
 where u.id = s.user_id and u.email is not null;

-- claim_signup_account() takes the client address (null: not known).
drop function public.claim_signup_account();

create function public.claim_signup_account(p_client text default null)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_setting private.signup_setting;
  v_client bytea;
begin
  select * into v_setting from private.signup_setting;
  if not coalesce(v_setting.enabled, false) then
    raise exception 'sign-up is off' using errcode = 'BP403';
  end if;
  v_client := case when nullif(btrim(coalesce(p_client, '')), '') is not null
                   then private.signup_hash(lower(btrim(p_client))) end;

  perform pg_advisory_xact_lock(hashtextextended('signup-account', 0));
  delete from private.signup_account_log where created_at < now() - interval '1 day';
  if (select count(*) from private.signup_account_log) >= v_setting.max_accounts_per_day then
    raise exception 'too many sign-ups today' using errcode = 'BP429';
  end if;
  if v_client is not null
     and (select count(*) from private.signup_account_log l where l.client_hash = v_client)
         >= v_setting.max_accounts_per_client_per_day then
    raise exception 'too many sign-ups from this client today' using errcode = 'BP429';
  end if;
  insert into private.signup_account_log (client_hash) values (v_client);
end;
$$;

comment on function public.claim_signup_account(text) is
  'Service role only (sign-up-account Edge Function, server#259, server#307): BP403 when sign-up is off, BP429 over the daily cap of the installation or of the client address (p_client, when known; only its HMAC is kept), else counts one request.';

create or replace function public.create_operator_for_signup(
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
  v_person bytea;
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
  v_person := private.signup_person_hash(v_email);
  -- The same mailbox under another spelling (Gmail dots, +tags) is the same
  -- person: flagged, not refused (server#307).
  if exists (select 1 from private.operator_signup s where s.person_hash = v_person) then
    v_reason := 'same_person';
  elsif not private.shared_email_domain(v_domain)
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

  insert into private.operator_signup (user_id, operator_id, email_domain, person_hash, referral_code, review_reason)
  values (p_user_id, v_operator, v_domain, v_person, v_referral, v_reason);

  return jsonb_build_object('operator_id', v_operator, 'slug', v_slug);
end;
$$;

revoke execute on function public.claim_signup_account(text) from public, anon, authenticated;
grant execute on function public.claim_signup_account(text) to service_role;
revoke execute on function private.signup_hash(text) from public, anon, authenticated;
revoke execute on function private.signup_person_hash(text) from public, anon, authenticated;
revoke execute on function private.signup_normalized_email(text) from public, anon, authenticated;
