-- Signing in with a staff card (server#392, step 3 of
-- buspilot-org/vehicle-app#24), on top of 20270225100000_shared_phones.sql and
-- 20270226100000_staff_cards.sql.
--
-- The card-sign-in Edge Function calls, with the service role:
--   1. card_sign_in(): checks the phone's secret, the card's secret and the
--      PIN (or the start code with a first PIN, or the old PIN with a new
--      one), and counts wrong tries, all under the person's lock.
--   2. Supabase Auth: a session through a sign-in link that is never sent.
--   3. record_card_session(): checks everything again under the locks and
--      records the session. Without this row the session would be a normal
--      one, so the function returns no token before it.
--   4. Supabase Auth: a refresh, so that the token it returns has gone
--      through the access token hook as a card session.
--
-- If the function dies between 2 and 3, Auth keeps a normal session whose tokens
-- nobody has. If it dies after 3, the log says signed_in and the card session
-- stays until its end, with nobody using it.
--
-- Wrong tries are returned, never raised: an error would undo the count.
-- Order of locks as in 20270226100000_staff_cards.sql.

alter table private.staff_card
  -- Changes with every new PIN, so that step 3 sees a PIN changed since step 1.
  add column pin_version uuid,
  -- When the PIN was first set after the last start code. Wrong PINs count
  -- towards the 20 in 30 days from here.
  add column first_pin_at timestamptz;

-- 4 digits, and none of those tried first: the same digit four times, runs up
-- or down (also over 9 and 0), a repeated pair, the years 1940 to 2029.
create function private.card_pin_ok(p_pin text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    p_pin ~ '^[0-9]{4}$'
    and strpos('01234567890123', p_pin) = 0
    and strpos('32109876543210', p_pin) = 0
    and substr(p_pin, 1, 2) <> substr(p_pin, 3, 2)
    and p_pin not between '1940' and '2029', false)
$$;

-- The PIN keyed with the card's secret, which the database does not have: a
-- copy of the database alone does not give the PINs away.
create function private.card_pin_key(p_pin text, p_card_secret text)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(extensions.hmac(p_pin, p_card_secret, 'sha256'), 'hex')
$$;

-- One step of the sign-in, by what is given:
--   nothing                    what to ask for: the PIN or the start code
--   p_pin                      check the PIN
--   p_start_code, p_new_pin    first PIN, or a new one after a start code
--   p_pin, p_new_pin           change the PIN; ends the card's sessions but
--                              p_keep_session (the one it is changed from)
-- Returns { status, … }. Only 'ok' and 'changed' mean success; 'ok' comes with
-- what the Edge Function needs to sign the person in.
create function public.card_sign_in(
  p_phone_secret text,
  p_card_secret text,
  p_pin text default null,
  p_start_code text default null,
  p_new_pin text default null,
  p_keep_session uuid default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_phone public.shared_phone;
  v_card private.staff_card;
  v_card_hash text := encode(extensions.digest(coalesce(p_card_secret, ''), 'sha256'), 'hex');
  v_wrong integer;
begin
  -- The phone first: without a registered phone nothing is counted, so nobody
  -- on the internet can lock a card.
  select p.* into v_phone
    from private.shared_phone_secret s
    join public.shared_phone p on p.id = s.phone_id
   where s.secret_hash = encode(extensions.digest(coalesce(p_phone_secret, ''), 'sha256'), 'hex');
  if v_phone.id is null then
    return jsonb_build_object('status', 'phone_not_registered');
  end if;

  -- The card, once without a lock to know whose lock to take.
  select c.* into v_card from private.staff_card c
   where c.secret_hash = v_card_hash and c.operator_id = v_phone.operator_id;
  if v_card.id is null then
    return jsonb_build_object('status', 'card_not_valid');
  end if;
  perform private.lock_for_card(v_card.operator_id, v_card.user_id, null);
  select c.* into v_card from private.staff_card c where c.id = v_card.id for update;
  if v_card.id is null then
    return jsonb_build_object('status', 'card_not_valid');
  end if;
  perform 1 from public.shared_phone p where p.id = v_phone.id for key share;
  if not found then
    return jsonb_build_object('status', 'phone_not_registered');
  end if;

  -- While locked or waiting nothing is checked, so the answer tells nothing.
  if v_card.locked_at is not null then
    return jsonb_build_object('status', 'locked');
  end if;
  if v_card.wait_until > now() then
    return jsonb_build_object('status', 'waiting',
      'retry_after', ceil(extract(epoch from v_card.wait_until - now()))::integer);
  end if;

  if v_card.pin_hash is null then
    -- No PIN yet: only the start code helps.
    if v_card.start_code_hash is null or v_card.start_code_expires_at <= now() or v_card.start_code_tries >= 5 then
      return jsonb_build_object('status', 'start_code_ended');
    end if;
    if p_start_code is null or p_new_pin is null then
      return jsonb_build_object('status', 'start_code_needed');
    end if;
    -- Before the code, so that an easy PIN does not use it up.
    if not private.card_pin_ok(p_new_pin) then
      return jsonb_build_object('status', 'pin_too_easy');
    end if;
    if extensions.crypt(p_start_code, v_card.start_code_hash) <> v_card.start_code_hash then
      update private.staff_card c set start_code_tries = c.start_code_tries + 1 where c.id = v_card.id;
      perform private.log_staff_card(v_card.operator_id, 'wrong_start_code', v_card.user_id, v_card.card_number,
                                     p_phone_id => v_phone.id, p_phone_name => v_phone.name);
      return jsonb_build_object('status',
        case when v_card.start_code_tries + 1 >= 5 then 'start_code_ended' else 'wrong_start_code' end);
    end if;
    v_card.pin_version := gen_random_uuid();
    update private.staff_card c
       set pin_hash = extensions.crypt(private.card_pin_key(p_new_pin, p_card_secret), extensions.gen_salt('bf', 10)),
           pin_version = v_card.pin_version,
           first_pin_at = clock_timestamp(),
           start_code_hash = null,
           start_code_expires_at = null,
           start_code_tries = 0,
           wrong_in_a_row = 0,
           wait_until = null
     where c.id = v_card.id;
    perform private.log_staff_card(v_card.operator_id, 'pin_set', v_card.user_id, v_card.card_number,
                                   p_phone_id => v_phone.id, p_phone_name => v_phone.name);
  else
    if p_pin is null then
      return jsonb_build_object('status', 'pin_needed');
    end if;
    if p_new_pin is not null and not private.card_pin_ok(p_new_pin) then
      return jsonb_build_object('status', 'pin_too_easy');
    end if;
    if extensions.crypt(private.card_pin_key(p_pin, p_card_secret), v_card.pin_hash) <> v_card.pin_hash then
      perform private.log_staff_card(v_card.operator_id, 'wrong_pin', v_card.user_id, v_card.card_number,
                                     p_phone_id => v_phone.id, p_phone_name => v_phone.name);
      v_wrong := v_card.wrong_in_a_row + 1;
      if v_wrong >= 10 or (
        select count(*) from private.staff_card_event e
         where e.user_id = v_card.user_id and e.operator_id = v_card.operator_id and e.kind = 'wrong_pin'
           and e.at >= greatest(v_card.first_pin_at, now() - interval '30 days')) >= 20
      then
        update private.staff_card c set wrong_in_a_row = v_wrong, locked_at = now(), wait_until = null where c.id = v_card.id;
        perform private.log_staff_card(v_card.operator_id, 'locked', v_card.user_id, v_card.card_number,
                                       p_phone_id => v_phone.id, p_phone_name => v_phone.name);
        return jsonb_build_object('status', 'locked');
      elsif v_wrong = 5 then
        update private.staff_card c set wrong_in_a_row = v_wrong, wait_until = now() + interval '15 minutes' where c.id = v_card.id;
        perform private.log_staff_card(v_card.operator_id, 'waiting', v_card.user_id, v_card.card_number,
                                       p_phone_id => v_phone.id, p_phone_name => v_phone.name);
        return jsonb_build_object('status', 'waiting', 'retry_after', 900);
      end if;
      update private.staff_card c set wrong_in_a_row = v_wrong where c.id = v_card.id;
      return jsonb_build_object('status', 'wrong_pin');
    end if;
    update private.staff_card c set wrong_in_a_row = 0, wait_until = null where c.id = v_card.id;

    if p_new_pin is not null then
      update private.staff_card c
         set pin_hash = extensions.crypt(private.card_pin_key(p_new_pin, p_card_secret), extensions.gen_salt('bf', 10)),
             pin_version = gen_random_uuid()
       where c.id = v_card.id;
      perform private.end_card_sessions(array(
        select cs.session_id from private.card_session cs
         where cs.card_id = v_card.id and cs.ended_at is null and cs.session_id is distinct from p_keep_session));
      perform private.log_staff_card(v_card.operator_id, 'pin_changed', v_card.user_id, v_card.card_number,
                                     p_phone_id => v_phone.id, p_phone_name => v_phone.name);
      return jsonb_build_object('status', 'changed');
    end if;
  end if;

  -- Only now, after the right PIN or code: a finder must not learn that the
  -- person has a role elsewhere. The email code still works for them.
  if not private.card_person_ok(v_card.operator_id, v_card.user_id) then
    return jsonb_build_object('status', 'use_email');
  end if;
  return jsonb_build_object(
    'status', 'ok',
    'card_id', v_card.id,
    'phone_id', v_phone.id,
    'user_id', v_card.user_id,
    'pin_version', v_card.pin_version,
    'email', (select u.email from auth.users u where u.id = v_card.user_id));
end;
$$;

comment on function public.card_sign_in(text, text, text, text, text, uuid) is
  'Checks a shared phone, a staff card and its PIN or start code, counts wrong tries, sets or changes the PIN (server#392). Returns a status. Service role only (card-sign-in Edge Function).';

-- Records a session that Auth just opened for the card: 16 hours at most.
-- Everything is checked again, since the office may have cancelled the card or
-- removed the phone in between. False: the session is deleted, and the caller
-- returns no token.
create function public.record_card_session(
  p_session_id uuid,
  p_card_id uuid,
  p_phone_id uuid,
  p_user_id uuid,
  p_pin_version uuid
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_card private.staff_card;
  v_phone public.shared_phone;
  v_ok boolean := false;
begin
  select c.* into v_card from private.staff_card c where c.id = p_card_id and c.user_id = p_user_id;
  if v_card.id is not null then
    perform private.lock_for_card(v_card.operator_id, v_card.user_id, null);
    select c.* into v_card from private.staff_card c where c.id = p_card_id for update;
    select p.* into v_phone from public.shared_phone p
     where p.id = p_phone_id and p.operator_id = v_card.operator_id for no key update;
    v_ok := v_card.id is not null and v_phone.id is not null
      and v_card.locked_at is null
      and v_card.pin_hash is not null and v_card.pin_version = p_pin_version
      and private.card_person_ok(v_card.operator_id, v_card.user_id);
    if v_ok then
      perform 1 from auth.sessions s where s.id = p_session_id and s.user_id = p_user_id for update;
      v_ok := found;
    end if;
  end if;
  if not coalesce(v_ok, false) then
    perform private.end_card_sessions(array[p_session_id]);
    return false;
  end if;
  insert into private.card_session (session_id, user_id, operator_id, card_id, phone_id, expires_at)
  values (p_session_id, p_user_id, v_card.operator_id, v_card.id, v_phone.id, now() + interval '16 hours');
  update private.staff_card c set last_used_at = now() where c.id = v_card.id;
  update public.shared_phone p set last_used_at = now() where p.id = v_phone.id;
  perform private.log_staff_card(v_card.operator_id, 'signed_in', v_card.user_id, v_card.card_number,
                                 p_phone_id => v_phone.id, p_phone_name => v_phone.name);
  return true;
end;
$$;

comment on function public.record_card_session(uuid, uuid, uuid, uuid, uuid) is
  'Records an Auth session as opened with a staff card, after checking card, phone, PIN and person again (server#392); false deletes the session. Service role only (card-sign-in Edge Function).';

-- For a sign-in that failed after Auth opened the session.
create function public.end_card_session(p_session_id uuid)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  select private.end_card_sessions(array[p_session_id])
$$;

comment on function public.end_card_session(uuid) is
  'Deletes a session whose sign-in with a staff card failed half way (server#392). Service role only (card-sign-in Edge Function).';

revoke execute on function private.card_pin_ok(text), private.card_pin_key(text, text) from public;
revoke execute on function
  public.card_sign_in(text, text, text, text, text, uuid),
  public.record_card_session(uuid, uuid, uuid, uuid, uuid),
  public.end_card_session(uuid)
from public, anon, authenticated;
grant execute on function
  public.card_sign_in(text, text, text, text, text, uuid),
  public.record_card_session(uuid, uuid, uuid, uuid, uuid),
  public.end_card_session(uuid)
to service_role;

-- -----------------------------------------------------------------------------
-- The access token hook: one refusal more
-- -----------------------------------------------------------------------------

-- Null: not a card session. Otherwise until when its next access token may
-- live: 15 minutes, never past the session's end; in the past: none. A card
-- locked by wrong PINs keeps its running sessions: they were opened with the
-- right one, and someone else's tries must not sign out a driver on a shift.
create function private.card_session_token_until(p_session_id uuid)
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select case
           when cs.ended_at is null and cs.expires_at > now()
            and exists (select 1 from private.staff_card c
                         where c.id = cs.card_id and c.user_id = cs.user_id)
            and exists (select 1 from public.shared_phone p where p.id = cs.phone_id and p.operator_id = cs.operator_id)
            and private.card_person_ok(cs.operator_id, cs.user_id)
           then least(cs.expires_at, now() + interval '15 minutes')
           else '-infinity'::timestamptz
         end
    from private.card_session cs
   where cs.session_id = p_session_id
$$;

revoke execute on function private.card_session_token_until(uuid) from public;

-- As in 20270209120000_account_address_guard.sql, plus the part marked #392.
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
        to_jsonb(least((event -> 'claims' ->> 'exp')::bigint, floor(extract(epoch from v_until))::bigint))));
    end if;
  end if;

  return jsonb_build_object('claims', event -> 'claims');
end
$$;
