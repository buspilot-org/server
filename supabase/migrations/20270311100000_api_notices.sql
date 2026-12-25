-- Notices through the public API: the database part (server#454).
--
-- An operator's own systems write notices to riders with a key. A notice is a
-- public.post like one from Office, so who sees it, the push, the apps'
-- change counters and the GTFS-Realtime alerts work as they do for Office.
-- The engine (engine/src/api/notices.ts) calls the functions below; they
-- decide everything that counts in the transaction that writes:
--
-- * Key, end, plan, permission and routes, as they are now. The engine's copy
--   of the keys can be a moment old; these are not.
-- * Target: one route in use, or all members (only a key for all routes).
-- * Limits for all keys of an operator together: 30 new notices an hour and
--   100 in 24 hours, 10 with a push an hour, and as many changes as new ones.
--   They count the log, which no app and no key can change, so deleting a
--   draft gives nothing back. Withdrawing is never refused by a limit.
-- * Idempotency-Key: kept for 24 hours with the answer, for a key and those
--   it replaced or was replaced by. Only hashes of the key and the request.
-- * A key changes only its own notices (private.api_key.family_id: a new key
--   takes over from the one it replaces). Once a person has saved, scheduled
--   or released one in Office, a key with only notices:draft cannot touch it.
-- * Each write is in the log (private.api_key_event).
--
-- public.api_notice says which posts came through the API and the key's name,
-- for Office (office#209). It is a table of its own because riders read
-- public.post, and the name of a key is none of their business.
--
-- One operator's writes run one after another (an advisory lock), so parallel
-- requests can neither pass a limit together nor create a notice twice.
--
-- Plain Postgres only; nothing that only the hosted Supabase has.

-- -----------------------------------------------------------------------------
-- Keys that replaced each other
-- -----------------------------------------------------------------------------

-- The first key of a line of replacements; null: the key itself. No foreign
-- key: ended keys are deleted after a year, their notices may go on.
alter table private.api_key add column family_id uuid;

with recursive line as (
  select k.id, k.id as first, k.replaced_by from private.api_key k
   where not exists (select 1 from private.api_key o where o.replaced_by = k.id)
  union all
  select k.id, l.first, k.replaced_by from line l join private.api_key k on k.id = l.replaced_by
)
update private.api_key k set family_id = l.first from line l where l.id = k.id and l.first <> k.id;

create function private.api_key_family(k private.api_key)
returns uuid
language sql
immutable
set search_path = ''
as $$
  select coalesce(k.family_id, k.id)
$$;

-- As in 20270308110000_api_keys.sql, plus family_id.
create or replace function public.replace_api_key(p_key_id uuid, p_end_old_now boolean, p_expires_at timestamptz default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_old private.api_key := private.own_api_key(p_key_id);
  v_new record;
begin
  perform private.require_current_api_key(v_old);
  if not private.entitlement_allows(v_old.operator_id, 'public_api') then
    perform private.raise_plan_limit('the plan has no public API', 'public_api', 'false');
  end if;
  if p_end_old_now is null then
    raise exception 'say whether the old key ends now' using errcode = 'invalid_parameter_value', hint = 'end_old_now';
  end if;
  perform private.api_key_check_end(p_expires_at);

  select * into v_new
    from private.insert_api_key(v_old.operator_id, v_old.name, v_old.permissions, v_old.all_routes, p_expires_at);
  update private.api_key k set family_id = private.api_key_family(v_old) where k.id = (v_new.o_row).id;
  -- Not set_api_key_routes(): the chosen routes may all be deleted by now.
  insert into private.api_key_route (key_id, operator_id, route_id)
  select (v_new.o_row).id, kr.operator_id, kr.route_id from private.api_key_route kr where kr.key_id = v_old.id;
  update private.api_key k
     set replaced_by = (v_new.o_row).id, replaced_at = now(), updated_at = clock_timestamp(),
         ended_at = case when p_end_old_now then now() end,
         expires_at = least(k.expires_at, now() + interval '7 days')
   where k.id = v_old.id;
  perform private.log_api_key(v_old, 'replaced');
  perform private.log_api_key(v_new.o_row, 'made');
  perform private.queue_api_key_mail(v_new.o_row, 'replaced');
  return jsonb_build_object('id', (v_new.o_row).id, 'key', v_new.o_key);
end;
$$;

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------

create table public.api_notice (
  post_id uuid primary key references public.post (id) on delete cascade,
  operator_id uuid not null references public.operator (id) on delete cascade,
  -- The key's name when it made the notice.
  key_name text not null,
  -- private.api_key_family() of the key.
  key_family uuid not null,
  created_at timestamptz not null default now(),
  -- Last saved, scheduled or released by a person.
  person_at timestamptz
);

create index api_notice_family_idx on public.api_notice (operator_id, key_family);

comment on table public.api_notice is
  'Posts that a key of the public API made (server#454), with the key''s name for Office. Read by owners and editors, never by riders. Written only by private.api_create_notice and the trigger on public.post.';

alter table public.api_notice enable row level security;
revoke all on public.api_notice from anon, authenticated;
grant select (post_id, operator_id, key_name, created_at, person_at) on public.api_notice to authenticated;
create policy "editors read which posts came through the API" on public.api_notice
  for select to authenticated
  using (private.can_edit(operator_id));

create table private.api_notice_request (
  key_family uuid not null,
  -- SHA-256 of the Idempotency-Key and of the request, in hex.
  idempotency_hash text not null check (idempotency_hash ~ '^[0-9a-f]{64}$'),
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  operator_id uuid not null references public.operator (id) on delete cascade,
  -- The notice as the first answer had it.
  notice jsonb not null,
  created_at timestamptz not null default now(),
  primary key (key_family, idempotency_hash)
);

create index api_notice_request_operator_idx on private.api_notice_request (operator_id);
create index api_notice_request_created_idx on private.api_notice_request (created_at);

comment on table private.api_notice_request is
  'Requests of the last 24 hours that made a notice through the public API, with the first answer (server#454): the same one again makes no second notice.';

alter table private.api_notice_request enable row level security;
revoke all on private.api_notice_request from public, anon, authenticated;

-- For the limit on notices with a push.
alter table private.api_key_event
  add column with_push boolean not null default false,
  add constraint api_key_event_push check (not with_push or kind = 'notice_created');
create index api_key_event_notice_idx on private.api_key_event (operator_id, kind, at) where notice_id is not null;

-- -----------------------------------------------------------------------------
-- A person took it over
-- -----------------------------------------------------------------------------

-- Any write from the apps, also one that changed nothing: they have read and
-- saved it.
create function private.api_notice_touched()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if private.is_app_write() then
    update public.api_notice n set person_at = now() where n.post_id = new.id;
  end if;
  return null;
end;
$$;

create trigger api_notice_touched after update on public.post
  for each row execute function private.api_notice_touched();

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------

-- The key covers this target now: a route in use, or null for all members.
create function private.api_key_covers(k private.api_key, p_route_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select case when p_route_id is null then k.all_routes
    else exists (select 1 from public.route r where r.id = p_route_id and r.operator_id = k.operator_id and r.active)
     and (k.all_routes or exists (select 1 from private.api_key_route kr where kr.key_id = k.id and kr.route_id = p_route_id))
  end
$$;

-- What the engine gets of a notice. Never who wrote it. The number of phones
-- only for the key's own notices; the engine hides small ones.
create function private.api_notice_json(p public.post, p_own boolean)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p.id, 'own', p_own, 'routeId', p.route_id, 'tripId', p.trip_instance_id,
    'category', p.category, 'title', p.title, 'body', p.body,
    'state', case when p.published_at is null then 'draft'
                  when p.published_at > now() then 'scheduled'
                  when p.expires_at <= now() then 'ended'
                  else 'published' end,
    'publishedAt', p.published_at, 'endsAt', p.expires_at, 'updatedAt', p.updated_at,
    'push', p_own and p.send_push,
    'phones', case when p_own and p.send_push then (select pp.recipients from public.post_push pp where pp.post_id = p.id) end)
$$;

-- The key, locked, if it may write notices now; else why not. The operator's
-- lock first: one write at a time.
create function private.api_notice_writer(p_key_id uuid, out o_key private.api_key, out o_refused text)
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_operator_id uuid;
begin
  select k.operator_id into v_operator_id from private.api_key k where k.id = p_key_id;
  if v_operator_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('api_notice:' || v_operator_id::text, 0));
    -- An owner who ends or changes the key waits for this write, or it for them.
    select * into o_key from private.api_key k where k.id = p_key_id for share;
  end if;
  o_refused := case
    when o_key.id is null or not private.api_key_open(o_key) then 'key_invalid'
    when not private.entitlement_allows(o_key.operator_id, 'public_api') then 'plan_required'
    when not o_key.permissions && array['notices:draft', 'notices:publish'] then 'permission_required'
  end;
end;
$$;

-- Seconds until one more is allowed; 0: now.
create function private.api_notice_wait(p_operator_id uuid, p_kind text, p_push_only boolean, p_max integer, p_window interval)
returns integer
language sql
stable
set search_path = ''
as $$
  select coalesce((
    select greatest(1, ceil(extract(epoch from e.at + p_window - now())))::integer
      from private.api_key_event e
     where e.operator_id = p_operator_id and e.kind = p_kind and e.at > now() - p_window
       and (not p_push_only or e.with_push)
     order by e.at desc
    offset p_max - 1 limit 1), 0)
$$;

create function private.log_api_notice(p_key private.api_key, p_kind text, p_notice_id uuid, p_push boolean default false)
returns void
language sql
volatile
set search_path = ''
as $$
  insert into private.api_key_event (operator_id, kind, key_id, key_name, notice_id, with_push)
  values (p_key.operator_id, p_kind, p_key.id, p_key.name, p_notice_id, p_push)
$$;

-- A cancellation needs an end; every end is ahead and within a year.
create function private.api_notice_end_ok(p_category public.post_category, p_ends_at timestamptz)
returns boolean
language sql
stable
set search_path = ''
as $$
  select case when p_ends_at is null then p_category <> 'cancellation'
    else p_ends_at > now() and p_ends_at <= now() + interval '1 year' end
$$;

-- A notice of this key's line that it may still touch, locked; else why not.
create function private.api_own_notice(p_key private.api_key, p_id uuid, out o_post public.post, out o_refused text)
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_person_at timestamptz;
begin
  select p.* into o_post from public.post p where p.id = p_id and p.operator_id = p_key.operator_id for update;
  -- Read after the lock: a person may have saved it while this waited.
  select n.person_at into v_person_at from public.api_notice n
   where n.post_id = o_post.id and n.key_family = private.api_key_family(p_key);
  -- Also when somebody gave it another target that the key does not cover.
  if not found or o_post.audience_id is not null or o_post.trip_instance_id is not null
     or not private.api_key_covers(p_key, o_post.route_id) then
    o_refused := 'not_found';
  elsif 'notices:publish' <> all (p_key.permissions) and (v_person_at is not null or o_post.published_at is not null) then
    o_refused := 'notice_locked';
  end if;
end;
$$;

-- -----------------------------------------------------------------------------
-- For the engine: writing. {"status": "ok", "notice": …} or why not:
-- key_invalid, plan_required, permission_required, not_found, notice_locked,
-- notice_ended, invalid_end, idempotency_key_reused, notice_limit (with
-- retryAfter in seconds). Then nothing was written.
-- -----------------------------------------------------------------------------

create function private.api_create_notice(
  p_key_id uuid,
  p_idempotency_hash text,
  p_request_hash text,
  -- Null: all members.
  p_route_id uuid,
  p_category public.post_category,
  p_title jsonb,
  p_body jsonb,
  p_ends_at timestamptz,
  p_push boolean,
  p_publish boolean
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_per_hour constant integer := 30;
  c_per_day constant integer := 100;
  c_push_per_hour constant integer := 10;
  v_got record;
  v_key private.api_key;
  v_refused text;
  v_first private.api_notice_request;
  v_wait integer;
  v_post public.post;
  v_notice jsonb;
begin
  select * into v_got from private.api_notice_writer(p_key_id);
  v_key := v_got.o_key;
  v_refused := v_got.o_refused;
  if v_refused is null and p_publish and 'notices:publish' <> all (v_key.permissions) then
    v_refused := 'permission_required';
  end if;
  -- A route that is being deleted: wait, then it is not found.
  perform 1 from public.route r where r.id = p_route_id and r.operator_id = v_key.operator_id for key share;
  if v_refused is null and not private.api_key_covers(v_key, p_route_id) then
    v_refused := 'not_found';
  end if;
  if v_refused is not null then
    return jsonb_build_object('status', v_refused);
  end if;

  delete from private.api_notice_request r
   where r.operator_id = v_key.operator_id and r.created_at <= now() - interval '24 hours';
  select * into v_first from private.api_notice_request r
   where r.key_family = private.api_key_family(v_key) and r.idempotency_hash = p_idempotency_hash;
  if found then
    return case when v_first.request_hash = p_request_hash
      then jsonb_build_object('status', 'ok', 'notice', v_first.notice, 'repeated', true)
      else jsonb_build_object('status', 'idempotency_key_reused') end;
  end if;

  if not private.api_notice_end_ok(p_category, p_ends_at) then
    return jsonb_build_object('status', 'invalid_end');
  end if;
  v_wait := greatest(
    private.api_notice_wait(v_key.operator_id, 'notice_created', false, c_per_hour, interval '1 hour'),
    private.api_notice_wait(v_key.operator_id, 'notice_created', false, c_per_day, interval '24 hours'),
    case when p_push then private.api_notice_wait(v_key.operator_id, 'notice_created', true, c_push_per_hour, interval '1 hour') end);
  if v_wait > 0 then
    return jsonb_build_object('status', 'notice_limit', 'retryAfter', v_wait);
  end if;

  -- Without created_by: no person wrote it, and riders read posts.
  insert into public.post (operator_id, route_id, category, title, body, published_at, expires_at, send_push)
  values (v_key.operator_id, p_route_id, p_category, p_title, p_body, case when p_publish then now() end, p_ends_at, p_push)
  returning * into v_post;
  insert into public.api_notice (post_id, operator_id, key_name, key_family)
  values (v_post.id, v_key.operator_id, v_key.name, private.api_key_family(v_key));
  perform private.log_api_notice(v_key, 'notice_created', v_post.id, p_push);
  v_notice := private.api_notice_json(v_post, true);
  insert into private.api_notice_request (key_family, idempotency_hash, request_hash, operator_id, notice)
  values (private.api_key_family(v_key), p_idempotency_hash, p_request_hash, v_key.operator_id, v_notice);
  return jsonb_build_object('status', 'ok', 'notice', v_notice, 'repeated', false);
end;
$$;

comment on function private.api_create_notice(uuid, text, text, uuid, public.post_category, jsonb, jsonb, timestamptz, boolean, boolean) is
  'The engine makes a notice for a key of the public API (server#454): a draft, or published at once. The same request within 24 hours gives the first answer again (repeated).';

-- Null title or body: as it is. p_set_end: p_ends_at counts, also null.
create function private.api_change_notice(
  p_key_id uuid, p_id uuid, p_title jsonb, p_body jsonb, p_set_end boolean, p_ends_at timestamptz
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_per_hour constant integer := 30;
  c_per_day constant integer := 100;
  v_got record;
  v_key private.api_key;
  v_refused text;
  v_post public.post;
  v_wait integer;
begin
  select * into v_got from private.api_notice_writer(p_key_id);
  v_key := v_got.o_key;
  v_refused := v_got.o_refused;
  if v_refused is null then
    select * into v_got from private.api_own_notice(v_key, p_id);
    v_post := v_got.o_post;
    v_refused := v_got.o_refused;
  end if;
  -- One that is over does not come back.
  if v_refused is null and v_post.published_at <= now() and v_post.expires_at <= now() then
    v_refused := 'notice_ended';
  end if;
  if v_refused is not null then
    return jsonb_build_object('status', v_refused);
  end if;
  -- A person may have scheduled it for later than the new end.
  if p_set_end and (not private.api_notice_end_ok(v_post.category, p_ends_at) or p_ends_at <= v_post.published_at) then
    return jsonb_build_object('status', 'invalid_end');
  end if;
  -- The same again (an answer was lost) writes nothing.
  if coalesce(p_title, v_post.title) = v_post.title and coalesce(p_body, v_post.body) = v_post.body
     and (not p_set_end or p_ends_at is not distinct from v_post.expires_at) then
    return jsonb_build_object('status', 'ok', 'notice', private.api_notice_json(v_post, true));
  end if;
  v_wait := greatest(
    private.api_notice_wait(v_key.operator_id, 'notice_changed', false, c_per_hour, interval '1 hour'),
    private.api_notice_wait(v_key.operator_id, 'notice_changed', false, c_per_day, interval '24 hours'));
  if v_wait > 0 then
    return jsonb_build_object('status', 'notice_limit', 'retryAfter', v_wait);
  end if;

  update public.post p
     set title = coalesce(p_title, p.title), body = coalesce(p_body, p.body),
         expires_at = case when p_set_end then p_ends_at else p.expires_at end
   where p.id = v_post.id
  returning * into v_post;
  perform private.log_api_notice(v_key, 'notice_changed', v_post.id);
  return jsonb_build_object('status', 'ok', 'notice', private.api_notice_json(v_post, true));
end;
$$;

comment on function private.api_change_notice(uuid, uuid, jsonb, jsonb, boolean, timestamptz) is
  'The engine changes text or end of a notice for the key that made it (server#454). No second push. An ended notice stays as it is.';

create function private.api_withdraw_notice(p_key_id uuid, p_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_got record;
  v_key private.api_key;
  v_refused text;
  v_post public.post;
begin
  select * into v_got from private.api_notice_writer(p_key_id);
  v_key := v_got.o_key;
  v_refused := v_got.o_refused;
  if v_refused is null then
    select * into v_got from private.api_own_notice(v_key, p_id);
    v_post := v_got.o_post;
    v_refused := v_got.o_refused;
  end if;
  if v_refused is not null then
    return jsonb_build_object('status', v_refused);
  end if;
  if v_post.published_at <= now() and v_post.expires_at <= now() then
    return jsonb_build_object('status', 'ok');
  end if;
  if v_post.published_at <= now() then
    -- As private.end_late_messages: a push that has not started is not sent any more.
    update public.post p set expires_at = greatest(now(), p.published_at + interval '1 microsecond') where p.id = v_post.id;
  else
    -- No rider has seen it.
    delete from public.post p where p.id = v_post.id;
  end if;
  perform private.log_api_notice(v_key, 'notice_withdrawn', v_post.id);
  return jsonb_build_object('status', 'ok');
end;
$$;

comment on function private.api_withdraw_notice(uuid, uuid) is
  'The engine takes back a notice for the key that made it (server#454): a published one ends now, one that no rider has seen is deleted. Asked again for an ended one: ok.';

-- -----------------------------------------------------------------------------
-- For the engine: reading
-- -----------------------------------------------------------------------------

-- The key's own notices in every state (ended ones for 30 days), and those
-- riders see now on the routes it covers; to all members only for a key with
-- all routes. Never one for a group. A late message from the crew is marked
-- by its tripId: the engine shows it only if it shows the trip. The newest
-- 200, without counting late messages, and fewer when their texts are longer
-- than about 1 MB together: the engine handles the list in the process that
-- also handles positions. With p_id only that one.
create function private.api_notices(p_key_id uuid, p_id uuid default null)
returns setof jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with k as (
    select x.* from private.api_key x
     where x.id = p_key_id and private.api_key_open(x) and 'notices:read' = any (x.permissions)
  ), own as (
    select n.post_id from k join public.api_notice n on n.operator_id = k.operator_id and n.key_family = coalesce(k.family_id, k.id)
  ), routes as (
    select r.id from k join public.route r on r.operator_id = k.operator_id and r.active
     where k.all_routes or exists (select 1 from private.api_key_route kr where kr.key_id = k.id and kr.route_id = r.id)
  ), readable as (
    select p as post, p.id in (select o.post_id from own o) as own, coalesce(p.published_at, p.created_at) as at, p.id, p.trip_instance_id
      from k join public.post p on p.operator_id = k.operator_id
     where (p_id is null or p.id = p_id)
       and p.audience_id is null
       and case when p.route_id is not null then p.route_id in (select r.id from routes r)
                else k.all_routes and p.trip_instance_id is null end
       and case when p.id in (select o.post_id from own o) then p.published_at is null or p.expires_at is null or p.expires_at > now() - interval '30 days'
                else p.published_at <= now() and (p.expires_at is null or p.expires_at > now()) end
  ), newest as (
    select r.post, r.own, r.at, r.id from (
      select x.*, sum(octet_length((x.post).title::text) + octet_length((x.post).body::text)) over (order by x.at desc, x.id rows between unbounded preceding and 1 preceding) as before
        from (select y.* from readable y where y.trip_instance_id is null order by y.at desc, y.id limit 200) x
    ) r where coalesce(r.before, 0) < 1000000
    union all
    select r.post, r.own, r.at, r.id from readable r where r.trip_instance_id is not null
  )
  select private.api_notice_json(n.post, n.own) from newest n order by n.at desc, n.id
$$;

comment on function private.api_notices(uuid, uuid) is
  'The engine reads the notices that a key of the public API with notices:read may see (server#454), newest first.';

-- -----------------------------------------------------------------------------
-- For Office: release exactly what was read (office#209)
-- -----------------------------------------------------------------------------

create function public.publish_post_now(p_post uuid, p_updated_at timestamptz)
returns public.post
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_updated_at timestamptz;
begin
  -- Locked until the release is done, so nothing changes in between.
  select p.updated_at into v_updated_at from public.post p
   where p.id = p_post and private.can_edit(p.operator_id) for update;
  if not found then
    raise exception 'post not found' using errcode = 'P0002';
  end if;
  if p_updated_at is distinct from v_updated_at then
    raise exception 'the post was changed meanwhile' using errcode = 'BP409';
  end if;
  return public.publish_post_now(p_post);
end;
$$;

comment on function public.publish_post_now(uuid, timestamptz) is
  'As publish_post_now(p_post), but only the version that was read (server#454): p_updated_at as last read, else BP409 and nothing is published. For drafts that a key of the public API can still change.';

-- -----------------------------------------------------------------------------
-- Cleaning up: as in 20270308110000_api_keys.sql, plus the remembered requests
-- -----------------------------------------------------------------------------

create or replace function private.purge_api_keys()
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  delete from private.api_key_mail where event_at < now() - interval '7 days';
  delete from private.api_key_event where at < now() - interval '1 year';
  delete from private.api_key_usage where day < current_date - 366;
  delete from private.api_key where least(ended_at, expires_at) < now() - interval '1 year';
  delete from private.api_notice_request where created_at <= now() - interval '24 hours';
$$;

comment on function private.purge_api_keys() is
  'Daily (server#451): emails after 7 days; log, usage and keys that ended after one year; remembered requests for notices after 24 hours (server#454).';

-- -----------------------------------------------------------------------------
-- Grants
-- -----------------------------------------------------------------------------

revoke execute on function
  private.api_key_family(private.api_key),
  private.api_notice_touched(),
  private.api_key_covers(private.api_key, uuid),
  private.api_notice_json(public.post, boolean),
  private.api_notice_writer(uuid),
  private.api_notice_wait(uuid, text, boolean, integer, interval),
  private.log_api_notice(private.api_key, text, uuid, boolean),
  private.api_notice_end_ok(public.post_category, timestamptz),
  private.api_own_notice(private.api_key, uuid),
  private.api_create_notice(uuid, text, text, uuid, public.post_category, jsonb, jsonb, timestamptz, boolean, boolean),
  private.api_change_notice(uuid, uuid, jsonb, jsonb, boolean, timestamptz),
  private.api_withdraw_notice(uuid, uuid),
  private.api_notices(uuid, uuid)
from public, anon, authenticated;

grant execute on function
  private.api_create_notice(uuid, text, text, uuid, public.post_category, jsonb, jsonb, timestamptz, boolean, boolean),
  private.api_change_notice(uuid, uuid, jsonb, jsonb, boolean, timestamptz),
  private.api_withdraw_notice(uuid, uuid),
  private.api_notices(uuid, uuid)
to service_role;

revoke execute on function public.publish_post_now(uuid, timestamptz) from public, anon;
grant execute on function public.publish_post_now(uuid, timestamptz) to authenticated;
