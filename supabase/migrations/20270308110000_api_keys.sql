-- Keys of the public API: the database part (server#451).
--
-- An operator's own systems will read trips and send notices with a key
-- (internal#64). Nothing accepts a key yet: the engine's check and the
-- endpoints follow with server#452. The requirements are in threat-model.md,
-- "The public API: requirements before it is built" (server#450).
--
-- * A key belongs to one operator, not to a person, and goes on working when
--   its maker leaves. Only real owners make, change, replace and end keys:
--   not editors, drivers, bus screens or Buspilot support, also not while
--   support access is open.
-- * The key is bpk_<8 characters>_<48 characters>. The first part is public
--   and tells keys apart; the second has 192 random bits. The key is returned
--   once; only its SHA-256 hash is stored. A slow password hash isn't needed:
--   nobody can guess 192 random bits.
-- * It covers all routes (also later ones) or chosen ones. When the last
--   chosen route is deleted it covers none, never all: all_routes is a column
--   of its own.
-- * Replacing makes a new key with the same name, permissions and routes. The
--   old one works for 7 more days or ends at once. The end date is not
--   copied: the owner sets the new one.
-- * Plan switch public_api: without it no key is made or replaced, and
--   existing ones are kept but refused (plan_allows in
--   private.api_keys_in_use). Ending and changing one always works.
-- * The engine hears of every change on the channel buspilot_api. It must
--   still compare expires_at with the clock itself, and reload from time to
--   time: a plan exception that runs out by date notifies nobody.
-- * Log: public.api_key_log() for what was done with and by keys (one year),
--   public.api_key_usage() for the number of requests per day. No contents,
--   no addresses.
-- * Emails to owners when a key is made or replaced, when it gets more (any
--   further permission, more routes), and before it ends: an outbox like the one for support access
--   (20270215100000_support_access_mails.sql), sent by the engine.
--
-- Plain Postgres only; nothing that only the hosted Supabase has.

-- -----------------------------------------------------------------------------
-- The plan switch: on for public transport too (before: only large)
-- -----------------------------------------------------------------------------

update public.plan
   set entitlements = entitlements || '{"public_api": true}'
 where key = 'public_transport';

-- -----------------------------------------------------------------------------
-- Tables (private: the apps reach them only through the functions below)
-- -----------------------------------------------------------------------------

-- The permissions a key can have, in the order Office shows them. The one
-- place to add one in the database; the engine's emails need its text too
-- (engine/src/mail/api-key-text.ts).
create function private.api_permissions()
returns text[]
language sql
immutable
set search_path = ''
as $$
  select array['trips:read', 'positions:read', 'vehicles:read', 'notices:read', 'notices:draft', 'notices:publish']
$$;

create table private.api_key (
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null references public.operator (id) on delete cascade,
  name text not null check (private.is_display_name(name)),
  -- The public part, bpk_ and 8 characters: to tell keys apart. Not secret.
  prefix text not null check (prefix ~ '^bpk_[0-9a-f]{8}$'),
  -- SHA-256 of the whole key, in hex.
  key_hash text not null unique check (key_hash ~ '^[0-9a-f]{64}$'),
  permissions text[] not null
    constraint api_key_permissions_known
      check (cardinality(permissions) > 0 and permissions <@ private.api_permissions()),
  -- Position and vehicle are parts of a trip.
  constraint api_key_permissions_need_trips
    check ('trips:read' = any (permissions) or not permissions && array['positions:read', 'vehicles:read']),
  -- false: only the routes in private.api_key_route, also when there are none.
  all_routes boolean not null,
  -- Null: no end.
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  -- Ended by an owner.
  ended_at timestamptz,
  -- The key that took its place; expires_at is then its last moment.
  replaced_by uuid references private.api_key (id) on delete set null,
  replaced_at timestamptz,
  -- The operator's local day of the last request.
  last_used_on date,
  -- The expires_at that owners were reminded of (or that was set too close to
  -- the end for a reminder).
  end_reminded_for timestamptz,
  unique (operator_id, id)
);

create index api_key_created_by_idx on private.api_key (created_by) where created_by is not null;
create index api_key_replaced_by_idx on private.api_key (replaced_by) where replaced_by is not null;

comment on table private.api_key is
  'Keys of the public API (server#451). Only a SHA-256 hash of the key. Written only through functions; deleted one year after the end.';

create table private.api_key_route (
  key_id uuid not null,
  operator_id uuid not null,
  route_id uuid not null,
  primary key (key_id, route_id),
  -- Key and route are of the same operator.
  foreign key (operator_id, key_id) references private.api_key (operator_id, id) on delete cascade,
  foreign key (operator_id, route_id) references public.route (operator_id, id) on delete cascade
);

create index api_key_route_key_idx on private.api_key_route (operator_id, key_id);
create index api_key_route_route_idx on private.api_key_route (operator_id, route_id);

comment on table private.api_key_route is
  'The chosen routes of a public API key with all_routes = false (server#451).';

create table private.api_key_event (
  id bigint generated always as identity primary key,
  operator_id uuid not null references public.operator (id) on delete cascade,
  at timestamptz not null default now(),
  -- What owners do with a key, and what a key writes (from server#454 on).
  kind text not null check (kind in (
    'made', 'changed', 'replaced', 'ended',
    'notice_created', 'notice_changed', 'notice_withdrawn'
  )),
  -- For changed: what (name, permissions, routes, expires_at).
  changes text[],
  -- No foreign keys, and the name as it was then: the entry outlives the key
  -- and the notice.
  key_id uuid not null,
  key_name text not null,
  notice_id uuid,
  -- The owner, with their name as it was then (null if they had set none);
  -- null for what a key did.
  by_user_id uuid references auth.users (id) on delete set null,
  by_name text,
  constraint api_key_event_notice check ((notice_id is not null) = (kind like 'notice\_%')),
  constraint api_key_event_changes check ((changes is not null) = (kind = 'changed'))
);

create index api_key_event_operator_idx on private.api_key_event (operator_id, id desc);
create index api_key_event_by_user_id_idx on private.api_key_event (by_user_id) where by_user_id is not null;
create index api_key_event_at_idx on private.api_key_event (at);

comment on table private.api_key_event is
  'Log of public API keys for owners (server#451), kept one year: what owners did with a key and which notices a key wrote. No contents and no addresses.';

create table private.api_key_usage (
  key_id uuid not null references private.api_key (id) on delete cascade,
  -- The operator's local day.
  day date not null,
  requests bigint not null check (requests > 0),
  primary key (key_id, day)
);

create index api_key_usage_day_idx on private.api_key_usage (day);

comment on table private.api_key_usage is
  'Number of requests per public API key and local day (server#451), kept one year. Written by the engine in batches.';

create table private.api_key_mail (
  id bigint generated always as identity primary key,
  key_id uuid not null references private.api_key (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('made', 'replaced', 'widened', 'ending')),
  -- For widened: the further permissions, and 'routes' for more routes.
  added text[],
  -- Who did it; null for ending.
  by_user_id uuid references auth.users (id) on delete set null,
  event_at timestamptz not null default now(),
  -- As in private.support_mail. failed: given up; unknown: the server may
  -- have taken it, not sent again.
  state text not null default 'queued' check (state in ('queued', 'sending', 'sent', 'failed', 'unknown')),
  attempts integer not null default 0,
  not_before timestamptz,
  claimed_at timestamptz,
  finished_at timestamptz,
  constraint api_key_mail_added check ((added is not null) = (kind = 'widened'))
);

create index api_key_mail_queued_idx on private.api_key_mail (event_at, id) where state in ('queued', 'sending');
create index api_key_mail_key_id_idx on private.api_key_mail (key_id);
create index api_key_mail_user_id_idx on private.api_key_mail (user_id);
create index api_key_mail_by_user_id_idx on private.api_key_mail (by_user_id) where by_user_id is not null;

comment on table private.api_key_mail is
  'Outbox of emails to owners about public API keys (server#451): one row per event and owner. No addresses. Rows are deleted after 7 days.';

alter table private.api_key enable row level security;
alter table private.api_key_route enable row level security;
alter table private.api_key_event enable row level security;
alter table private.api_key_usage enable row level security;
alter table private.api_key_mail enable row level security;
revoke all on private.api_key, private.api_key_route, private.api_key_event, private.api_key_usage, private.api_key_mail
  from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Telling the engine: 'key:<operator id>', or 'plan' when a plan changed
-- -----------------------------------------------------------------------------

create function private.notify_api_key_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_notify('buspilot_api', 'key:' || coalesce(new.operator_id, old.operator_id)::text);
  return null;
end;
$$;

create function private.notify_api_plan_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_notify('buspilot_api', 'plan');
  return null;
end;
$$;

create trigger notify_api_key_insert after insert on private.api_key
  for each row execute function private.notify_api_key_change();
-- Not when only the last day used or the reminder changed.
create trigger notify_api_key_update after update on private.api_key
  for each row
  when (
    (old.name, old.key_hash, old.permissions, old.all_routes, old.expires_at, old.ended_at, old.replaced_by)
    is distinct from
    (new.name, new.key_hash, new.permissions, new.all_routes, new.expires_at, new.ended_at, new.replaced_by)
  )
  execute function private.notify_api_key_change();
create trigger notify_api_key_delete after delete on private.api_key
  for each row execute function private.notify_api_key_change();
create trigger notify_api_key_route after insert or update or delete on private.api_key_route
  for each row execute function private.notify_api_key_change();

-- The plan switch.
create trigger notify_api_plan_operator after update on public.operator
  for each row when (old.plan is distinct from new.plan)
  execute function private.notify_api_plan_change();
create trigger notify_api_plan_defaults after update on public.plan
  for each row when (old.entitlements -> 'public_api' is distinct from new.entitlements -> 'public_api')
  execute function private.notify_api_plan_change();
create trigger notify_api_plan_override_insert after insert on public.operator_entitlement_override
  for each row when (new.key = 'public_api')
  execute function private.notify_api_plan_change();
create trigger notify_api_plan_override_update after update on public.operator_entitlement_override
  for each row when (new.key = 'public_api' or old.key = 'public_api')
  execute function private.notify_api_plan_change();
create trigger notify_api_plan_override_delete after delete on public.operator_entitlement_override
  for each row when (old.key = 'public_api')
  execute function private.notify_api_plan_change();
create trigger notify_api_plan_enforced after update on private.billing_setting
  for each row when (old.enforce_limits is distinct from new.enforce_limits)
  execute function private.notify_api_plan_change();

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------

-- Works now, apart from the plan.
create function private.api_key_open(k private.api_key)
returns boolean
language sql
stable
set search_path = ''
as $$
  select k.ended_at is null and (k.expires_at is null or k.expires_at > now())
$$;

-- The given permissions once each, in the order of private.api_permissions().
-- Raises on an unknown one, on none, and on one that needs trips:read.
create function private.api_permissions_clean(p_permissions text[])
returns text[]
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_clean text[] := array(
    select x.p from unnest(private.api_permissions()) with ordinality as x(p, n)
     where x.p = any (p_permissions) order by x.n);
begin
  if cardinality(v_clean) = 0
     or exists (select 1 from unnest(p_permissions) q where q is null or q <> all (private.api_permissions())) then
    raise exception 'permissions must be one or more of %', array_to_string(private.api_permissions(), ', ')
      using errcode = 'invalid_parameter_value', hint = 'permissions';
  end if;
  if v_clean && array['positions:read', 'vehicles:read'] and 'trips:read' <> all (v_clean) then
    raise exception 'positions:read and vehicles:read need trips:read'
      using errcode = 'invalid_parameter_value', hint = 'permissions';
  end if;
  return v_clean;
end;
$$;

create function private.api_key_name_clean(p_name text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_name text := private.clean_display_name(p_name);
begin
  if v_name is null or not private.is_display_name(v_name) then
    raise exception 'key name must be 1-60 characters without control characters'
      using errcode = 'invalid_parameter_value', hint = 'name';
  end if;
  return v_name;
end;
$$;

create function private.api_key_check_end(p_expires_at timestamptz)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if p_expires_at is not null and (p_expires_at <= now() or not isfinite(p_expires_at)) then
    raise exception 'the end must be in the future' using errcode = 'invalid_parameter_value', hint = 'expires_at';
  end if;
  -- Also keeps out dates that other programs cannot read.
  if p_expires_at > now() + interval '10 years' then
    raise exception 'the end must be within 10 years' using errcode = 'invalid_parameter_value', hint = 'expires_at';
  end if;
end;
$$;

-- An end this close is known to whoever set it; no reminder.
create function private.api_key_reminder_done(p_expires_at timestamptz)
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select case when p_expires_at <= now() + interval '14 days' then p_expires_at end
$$;

-- Saves the chosen routes of a key and answers whether any were removed or
-- added.
create function private.set_api_key_routes(
  p_operator_id uuid, p_key_id uuid, p_all_routes boolean, p_route_ids uuid[],
  out o_removed boolean, out o_added boolean)
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_all_routes is null or p_all_routes = (cardinality(coalesce(p_route_ids, '{}')) > 0) then
    raise exception 'choose all routes or at least one route'
      using errcode = 'invalid_parameter_value', hint = 'routes';
  end if;
  -- The same answer for an unknown route and one of another operator.
  if exists (
    select 1 from unnest(p_route_ids) x(id)
     where not exists (select 1 from public.route r where r.id = x.id and r.operator_id = p_operator_id)
  ) then
    raise exception 'route not found' using errcode = 'invalid_parameter_value', hint = 'routes';
  end if;
  delete from private.api_key_route kr
   where kr.key_id = p_key_id and kr.route_id <> all (coalesce(p_route_ids, '{}'));
  o_removed := found;
  insert into private.api_key_route (key_id, operator_id, route_id)
  select distinct p_key_id, p_operator_id, x.id from unnest(p_route_ids) x(id)
  on conflict do nothing;
  o_added := found;
end;
$$;

-- One log entry by the signed-in owner.
create function private.log_api_key(p_key private.api_key, p_kind text, p_changes text[] default null)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  insert into private.api_key_event (operator_id, kind, changes, key_id, key_name, by_user_id, by_name)
  values (p_key.operator_id, p_kind, p_changes, p_key.id, p_key.name, (select auth.uid()),
          (select sp.display_name from public.staff_profile sp where sp.user_id = (select auth.uid())))
$$;

-- One row per owner of the operator now.
create function private.queue_api_key_mail(p_key private.api_key, p_kind text, p_added text[] default null)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  insert into private.api_key_mail (key_id, user_id, kind, added, by_user_id)
  select p_key.id, sr.user_id, p_kind, p_added, case when p_kind <> 'ending' then (select auth.uid()) end
    from public.staff_role sr
   where sr.operator_id = p_key.operator_id and sr.role = 'owner'
$$;

-- Makes the row and the key itself. The caller has checked everything else
-- and holds the operator's lock.
create function private.insert_api_key(
  p_operator_id uuid, p_name text, p_permissions text[], p_all_routes boolean, p_expires_at timestamptz,
  out o_row private.api_key, out o_key text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_max_per_day constant integer := 30;
  v_prefix text := 'bpk_' || encode(extensions.gen_random_bytes(4), 'hex');
begin
  -- Replaced keys count too: each new key sends every owner an email.
  if (select count(*) from private.api_key k
       where k.operator_id = p_operator_id and k.created_at > now() - interval '1 day') >= c_max_per_day then
    raise exception 'too many new keys today (at most %)', c_max_per_day using errcode = 'BP429';
  end if;
  o_key := v_prefix || '_' || encode(extensions.gen_random_bytes(24), 'hex');
  insert into private.api_key (operator_id, name, prefix, key_hash, permissions, all_routes, expires_at, created_by, end_reminded_for)
  values (p_operator_id, p_name, v_prefix, encode(extensions.digest(o_key, 'sha256'), 'hex'), p_permissions, p_all_routes,
          p_expires_at, (select auth.uid()), private.api_key_reminder_done(p_expires_at))
  returning * into o_row;
end;
$$;

-- The key, locked, for one of its operator's owners. One answer for an
-- unknown key, one of another operator and a caller who is no owner. The
-- operator's lock first: one change of an operator's keys at a time.
create function private.own_api_key(p_key_id uuid)
returns private.api_key
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_operator_id uuid;
  v_key private.api_key;
begin
  select k.operator_id into v_operator_id from private.api_key k where k.id = p_key_id;
  if v_operator_id is null or not private.staff_has_role(v_operator_id, '{owner}') then
    raise exception 'key not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('api_key:' || v_operator_id::text, 0));
  select * into v_key from private.api_key k where k.id = p_key_id for update;
  if not found then
    raise exception 'key not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  return v_key;
end;
$$;

-- Ended, expired and replaced keys stay as they are: an owner makes a new one.
create function private.require_current_api_key(k private.api_key)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if not private.api_key_open(k) or k.replaced_at is not null then
    raise exception 'the key has ended or was replaced' using errcode = 'object_not_in_prerequisite_state';
  end if;
end;
$$;

-- -----------------------------------------------------------------------------
-- For owners (Office)
-- -----------------------------------------------------------------------------

create function public.create_api_key(
  p_operator_id uuid,
  p_name text,
  p_all_routes boolean,
  p_route_ids uuid[] default '{}',
  p_permissions text[] default '{trips:read}',
  p_expires_at timestamptz default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_max_active constant integer := 10;
  v_name text;
  v_permissions text[];
  v_new record;
begin
  if p_operator_id is null or not private.staff_has_role(p_operator_id, '{owner}') then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if not private.entitlement_allows(p_operator_id, 'public_api') then
    perform private.raise_plan_limit('the plan has no public API', 'public_api', 'false');
  end if;
  v_name := private.api_key_name_clean(p_name);
  v_permissions := private.api_permissions_clean(p_permissions);
  perform private.api_key_check_end(p_expires_at);

  perform pg_advisory_xact_lock(hashtextextended('api_key:' || p_operator_id::text, 0));
  -- A replaced key in its last days doesn't count: its successor does.
  if (select count(*) from private.api_key k
       where k.operator_id = p_operator_id and private.api_key_open(k) and k.replaced_at is null) >= c_max_active then
    raise exception 'limit exceeded: active API keys per operator (at most %)', c_max_active
      using errcode = 'program_limit_exceeded', hint = 'limit:api_keys_per_operator:' || c_max_active;
  end if;

  select * into v_new from private.insert_api_key(p_operator_id, v_name, v_permissions, p_all_routes is true, p_expires_at);
  perform private.set_api_key_routes(p_operator_id, (v_new.o_row).id, p_all_routes, p_route_ids);
  perform private.log_api_key(v_new.o_row, 'made');
  perform private.queue_api_key_mail(v_new.o_row, 'made');
  return jsonb_build_object('id', (v_new.o_row).id, 'key', v_new.o_key);
end;
$$;

comment on function public.create_api_key(uuid, text, boolean, uuid[], text[], timestamptz) is
  'Owners make a key for the public API (server#451): {id, key}. The key is returned only here; the database keeps its hash. Either p_all_routes or p_route_ids. 42501 not an owner, 22023 wrong input (hint: the field), 54000 plan without the API or already 10 active keys, BP429 too many today.';

-- Saves the whole form.
create function public.update_api_key(
  p_key_id uuid,
  p_updated_at timestamptz,
  p_name text,
  p_all_routes boolean,
  p_route_ids uuid[],
  p_permissions text[],
  p_expires_at timestamptz
)
returns timestamptz
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_old private.api_key := private.own_api_key(p_key_id);
  v_new private.api_key;
  v_changes text[] := '{}';
  c_max_widened_per_day constant integer := 30;
  v_routes record;
  v_added text[];
begin
  perform private.require_current_api_key(v_old);
  -- Otherwise a form opened earlier could give back a permission that
  -- another owner has just taken away.
  if p_updated_at is distinct from v_old.updated_at then
    raise exception 'someone else changed the key meanwhile' using errcode = 'BP409';
  end if;
  v_new := v_old;
  v_new.name := private.api_key_name_clean(p_name);
  v_new.permissions := private.api_permissions_clean(p_permissions);
  v_new.all_routes := p_all_routes;
  v_new.expires_at := p_expires_at;
  if v_new.expires_at is distinct from v_old.expires_at then
    perform private.api_key_check_end(p_expires_at);
    v_new.end_reminded_for := private.api_key_reminder_done(p_expires_at);
    v_changes := v_changes || 'expires_at'::text;
  end if;
  if v_new.name <> v_old.name then
    v_changes := v_changes || 'name'::text;
  end if;
  if v_new.permissions <> v_old.permissions then
    v_changes := v_changes || 'permissions'::text;
  end if;
  if p_all_routes is false and cardinality(coalesce(p_route_ids, '{}')) = 0 and not v_old.all_routes
     and not exists (select 1 from private.api_key_route kr where kr.key_id = p_key_id) then
    -- Its last chosen route was deleted: it can stay without any.
    select false as o_removed, false as o_added into v_routes;
  else
    select * into v_routes from private.set_api_key_routes(v_old.operator_id, p_key_id, p_all_routes, p_route_ids);
  end if;
  if v_routes.o_removed or v_routes.o_added or v_new.all_routes <> v_old.all_routes then
    v_changes := v_changes || 'routes'::text;
  end if;
  if v_changes = '{}' then
    return v_old.updated_at;
  end if;

  update private.api_key k
     set name = v_new.name, permissions = v_new.permissions, all_routes = v_new.all_routes,
         expires_at = v_new.expires_at, end_reminded_for = v_new.end_reminded_for, updated_at = clock_timestamp()
   where k.id = p_key_id
  returning * into v_new;
  perform private.log_api_key(v_new, 'changed', v_changes);
  -- What the key can do now and could not before.
  v_added := array(select x.p from unnest(v_new.permissions) x(p) where x.p <> all (v_old.permissions));
  if not v_old.all_routes and (v_new.all_routes or v_routes.o_added) then
    v_added := v_added || 'routes'::text;
  end if;
  if v_added <> '{}' then
    -- Each sends every owner an email. Taking away and ending always work.
    if (select count(distinct m.event_at)
          from private.api_key_mail m join private.api_key k on k.id = m.key_id
         where k.operator_id = v_old.operator_id and m.kind = 'widened'
           and m.event_at > now() - interval '1 day') >= c_max_widened_per_day then
      raise exception 'API keys were given more too often today (at most % times)', c_max_widened_per_day using errcode = 'BP429';
    end if;
    perform private.queue_api_key_mail(v_new, 'widened', v_added);
  end if;
  return v_new.updated_at;
end;
$$;

comment on function public.update_api_key(uuid, timestamptz, text, boolean, uuid[], text[], timestamptz) is
  'Owners change a key of the public API (server#451): name, routes, permissions and end, all together. p_updated_at: as last read (list_api_keys), else BP409. Returns the new updated_at. 55000: the key has ended or was replaced. BP429: keys were given more 30 times today already.';

create function public.replace_api_key(p_key_id uuid, p_end_old_now boolean, p_expires_at timestamptz default null)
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

comment on function public.replace_api_key(uuid, boolean, timestamptz) is
  'Owners replace a key of the public API (server#451): {id, key} of a new one with the same name, permissions and routes, and its own end. The old one ends now or after 7 days (never later than its own end). 55000: the key has ended or was replaced already.';

create function public.end_api_key(p_key_id uuid)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_key private.api_key := private.own_api_key(p_key_id);
begin
  if not private.api_key_open(v_key) then
    return false;
  end if;
  update private.api_key k set ended_at = now(), updated_at = clock_timestamp() where k.id = p_key_id;
  perform private.log_api_key(v_key, 'ended');
  return true;
end;
$$;

comment on function public.end_api_key(uuid) is
  'Owners end a key of the public API now, also a replaced one in its last days (server#451). false: it had ended before.';

create function public.list_api_keys(p_operator_id uuid)
returns table (
  id uuid,
  name text,
  prefix text,
  state text,
  permissions text[],
  all_routes boolean,
  route_ids uuid[],
  expires_at timestamptz,
  created_at timestamptz,
  created_by uuid,
  created_by_name text,
  updated_at timestamptz,
  ended_at timestamptz,
  replaced_by uuid,
  last_used_on date
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_operator_id is null or not private.staff_has_role(p_operator_id, '{owner}') then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  return query
  select k.id, k.name, k.prefix,
         case when k.ended_at is not null then 'ended'
              when not private.api_key_open(k) then case when k.replaced_at is null then 'expired' else 'ended' end
              when k.replaced_at is not null then 'replaced'
              else 'active' end,
         k.permissions, k.all_routes,
         array(select kr.route_id from private.api_key_route kr where kr.key_id = k.id order by kr.route_id),
         k.expires_at, k.created_at, k.created_by,
         (select sp.display_name from public.staff_profile sp where sp.user_id = k.created_by),
         k.updated_at, k.ended_at, k.replaced_by, k.last_used_on
    from private.api_key k
   where k.operator_id = p_operator_id
   order by k.created_at desc, k.id;
end;
$$;

comment on function public.list_api_keys(uuid) is
  'The operator''s keys of the public API for its owners (server#451), without the key or its hash. state: active, replaced (still works until expires_at), expired, ended. Whether the plan has the API: operator_entitlements().';

create function public.api_key_log(
  p_operator_id uuid,
  p_key_id uuid default null,
  p_before bigint default null,
  p_limit integer default 100
)
returns table (
  id bigint,
  at timestamptz,
  kind text,
  changes text[],
  key_id uuid,
  key_name text,
  notice_id uuid,
  by_user_id uuid,
  by_name text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_operator_id is null or not private.staff_has_role(p_operator_id, '{owner}') then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  return query
  select e.id, e.at, e.kind, e.changes, e.key_id, e.key_name, e.notice_id, e.by_user_id, e.by_name
    from private.api_key_event e
   where e.operator_id = p_operator_id
     and (p_key_id is null or e.key_id = p_key_id)
     and (p_before is null or e.id < p_before)
   order by e.id desc
   limit least(greatest(coalesce(p_limit, 100), 1), 200);
end;
$$;

comment on function public.api_key_log(uuid, uuid, bigint, integer) is
  'What owners did with keys of the public API and which notices keys wrote, newest first, one year (server#451). Owners only. At most 200 at a time; p_before: the smallest id so far.';

create function public.api_key_usage(p_operator_id uuid, p_days integer default 30)
returns table (key_id uuid, day date, requests bigint)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_operator_id is null or not private.staff_has_role(p_operator_id, '{owner}') then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  return query
  select u.key_id, u.day, u.requests
    from private.api_key k
    join private.api_key_usage u on u.key_id = k.id
    join public.operator o on o.id = k.operator_id
   where k.operator_id = p_operator_id
     and u.day > (now() at time zone o.timezone)::date - least(greatest(coalesce(p_days, 30), 1), 366)
   order by u.day desc, u.key_id;
end;
$$;

comment on function public.api_key_usage(uuid, integer) is
  'Requests per key of the public API and local day, for the last p_days days (today included, at most 366; server#451). Owners only. Days without requests have no row.';

-- -----------------------------------------------------------------------------
-- For the engine
-- -----------------------------------------------------------------------------

-- Every key that has not ended, of one operator or all.
create function private.api_keys_in_use(p_operator_id uuid default null)
returns table (
  id uuid, operator_id uuid, key_hash text, name text, permissions text[],
  all_routes boolean, route_ids uuid[], expires_at timestamptz, plan_allows boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select k.id, k.operator_id, k.key_hash, k.name, k.permissions, k.all_routes,
         array(select kr.route_id from private.api_key_route kr where kr.key_id = k.id order by kr.route_id),
         k.expires_at, p.allows
    from private.api_key k
    join (
      select o.operator_id, private.entitlement_allows(o.operator_id, 'public_api') as allows
        from (select distinct x.operator_id from private.api_key x
               where p_operator_id is null or x.operator_id = p_operator_id) o
    ) p on p.operator_id = k.operator_id
   where private.api_key_open(k)
$$;

comment on function private.api_keys_in_use(uuid) is
  'For the engine (server#451): the keys of the public API that work now, with their hash. The engine compares expires_at with the clock on every request and refuses the key while plan_allows is false. Read again on buspilot_api and from time to time.';

-- Adds requests that the engine counted: [{"key": "<id>", "requests": 12}, …].
-- They count for the operator's local day of the call. Keys that are gone
-- are skipped.
create function private.add_api_key_requests(p_counts jsonb)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  -- In one order, so that two engines never wait for each other.
  select 1 from private.api_key k
   where k.id in (select c.key from jsonb_to_recordset(p_counts) as c(key uuid))
   order by k.id for no key update;
  with counts as (
    select k.id, (now() at time zone o.timezone)::date as day, sum(c.requests)::bigint as requests
      from jsonb_to_recordset(p_counts) as c(key uuid, requests bigint)
      join private.api_key k on k.id = c.key
      join public.operator o on o.id = k.operator_id
     where c.requests > 0
     group by k.id, o.timezone
  ), added as (
    insert into private.api_key_usage as u (key_id, day, requests)
    select c.id, c.day, c.requests from counts c order by c.id
    on conflict (key_id, day) do update set requests = u.requests + excluded.requests
  )
  update private.api_key k
     set last_used_on = c.day
    from counts c
   where k.id = c.id and k.last_used_on is distinct from c.day
$$;

comment on function private.add_api_key_requests(jsonb) is
  'The engine adds the requests it counted per key of the public API since the last call (server#451).';

-- -----------------------------------------------------------------------------
-- Emails (sent by the engine, as private.claim_support_mail)
-- -----------------------------------------------------------------------------

-- Keys that end within 14 days, once per end date. Not for replaced keys and
-- not while the plan has no API. A reminder still waiting for a key that was
-- extended, replaced or ended meanwhile is dropped.
create function private.queue_ending_api_key_mails()
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_key private.api_key;
begin
  delete from private.api_key_mail m
   using private.api_key k
   where k.id = m.key_id and m.kind = 'ending' and m.state = 'queued'
     and (k.ended_at is not null or k.replaced_at is not null or k.expires_at is null
          or k.expires_at <= now() or k.end_reminded_for is distinct from k.expires_at);
  for v_key in
    select k.* from private.api_key k
     where k.ended_at is null and k.replaced_at is null
       and k.expires_at > now() and k.expires_at <= now() + interval '14 days'
       and k.end_reminded_for is distinct from k.expires_at
       and private.entitlement_allows(k.operator_id, 'public_api')
       for update of k skip locked
  loop
    update private.api_key k set end_reminded_for = k.expires_at where k.id = v_key.id;
    perform private.queue_api_key_mail(v_key, 'ending');
  end loop;
end;
$$;

-- Takes the next email to send and marks it as being sent; no row when there
-- is none. The rules of private.claim_support_mail(): only to people who are
-- still owners, a person's emails about one operator in order, nothing older
-- than 3 days, never twice.
create function private.claim_api_key_mail()
returns table (
  id bigint, kind text, added text[], attempts integer, email text, operator_name jsonb, timezone text,
  -- Who did it: their name, else their address; null if they are no longer
  -- staff, and for ending.
  actor text,
  key_name text, key_prefix text, permissions text[], all_routes boolean, expires_at timestamptz,
  -- Ended by an owner since.
  ended_at timestamptz,
  -- For replaced: until when the old key works; in the past when it ended at once.
  old_key_until timestamptz
)
language sql
volatile
security definer
set search_path = ''
as $$
  with next as (
    select m.id
      from private.api_key_mail m
      join private.api_key k on k.id = m.key_id
     where m.state = 'queued'
       and m.event_at > now() - interval '3 days'
       and (m.not_before is null or m.not_before <= now())
       and exists (
         select 1 from public.staff_role sr join auth.users u on u.id = sr.user_id
          where sr.operator_id = k.operator_id and sr.user_id = m.user_id and sr.role = 'owner'
            and u.email <> '' and u.deleted_at is null)
       and not exists (
         select 1 from private.api_key_mail e join private.api_key ek on ek.id = e.key_id
          where e.user_id = m.user_id and ek.operator_id = k.operator_id
            and (e.event_at, e.id) < (m.event_at, m.id)
            and e.event_at > now() - interval '3 days'
            and (e.state = 'queued' or (e.state = 'sending' and e.claimed_at > now() - interval '10 minutes')))
     order by m.event_at, m.id
     limit 1
       for update of m skip locked
  ), taken as (
    update private.api_key_mail m
       set state = 'sending', attempts = m.attempts + 1, claimed_at = now(), not_before = null
      from next
     where m.id = next.id
    returning m.*
  )
  select t.id, t.kind, t.added, t.attempts, u.email::text, o.name, o.timezone,
         (select coalesce(sp.display_name, au.email::text)
            from public.staff_role asr
            join auth.users au on au.id = asr.user_id
            left join public.staff_profile sp on sp.user_id = asr.user_id
           where asr.operator_id = k.operator_id and asr.user_id = t.by_user_id),
         k.name, k.prefix, k.permissions, k.all_routes, k.expires_at, k.ended_at,
         case when t.kind = 'replaced' then
           (select coalesce(old.ended_at, old.expires_at) from private.api_key old where old.replaced_by = k.id) end
    from taken t
    join private.api_key k on k.id = t.key_id
    join public.operator o on o.id = k.operator_id
    join auth.users u on u.id = t.user_id
$$;

comment on function private.claim_api_key_mail() is
  'The engine takes the next email about public API keys to send (server#451). Only a caller that got a row may send, once.';

create function private.finish_api_key_mail(p_id bigint, p_state text, p_retry_after interval default null)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  update private.api_key_mail m
     set state = p_state,
         not_before = case when p_state = 'queued' then now() + p_retry_after end,
         finished_at = case when p_state <> 'queued' then now() end
   where m.id = p_id and m.state = 'sending'
$$;

-- -----------------------------------------------------------------------------
-- Cleaning up
-- -----------------------------------------------------------------------------

create function private.purge_api_keys()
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
$$;

comment on function private.purge_api_keys() is
  'Daily (server#451): emails after 7 days; log, usage and keys that ended after one year.';

select cron.schedule('buspilot-purge-api-keys', '17 19 * * *', 'select private.purge_api_keys()');

-- -----------------------------------------------------------------------------
-- Grants
-- -----------------------------------------------------------------------------

revoke execute on function
  private.api_permissions(),
  private.notify_api_key_change(),
  private.notify_api_plan_change(),
  private.api_key_open(private.api_key),
  private.api_permissions_clean(text[]),
  private.api_key_name_clean(text),
  private.api_key_check_end(timestamptz),
  private.api_key_reminder_done(timestamptz),
  private.set_api_key_routes(uuid, uuid, boolean, uuid[]),
  private.log_api_key(private.api_key, text, text[]),
  private.queue_api_key_mail(private.api_key, text, text[]),
  private.insert_api_key(uuid, text, text[], boolean, timestamptz),
  private.own_api_key(uuid),
  private.require_current_api_key(private.api_key),
  private.api_keys_in_use(uuid),
  private.add_api_key_requests(jsonb),
  private.queue_ending_api_key_mails(),
  private.claim_api_key_mail(),
  private.finish_api_key_mail(bigint, text, interval),
  private.purge_api_keys()
from public, anon, authenticated;

grant execute on function
  private.api_keys_in_use(uuid),
  private.add_api_key_requests(jsonb),
  private.queue_ending_api_key_mails(),
  private.claim_api_key_mail(),
  private.finish_api_key_mail(bigint, text, interval),
  private.purge_api_keys()
to service_role;

revoke execute on function
  public.create_api_key(uuid, text, boolean, uuid[], text[], timestamptz),
  public.update_api_key(uuid, timestamptz, text, boolean, uuid[], text[], timestamptz),
  public.replace_api_key(uuid, boolean, timestamptz),
  public.end_api_key(uuid),
  public.list_api_keys(uuid),
  public.api_key_log(uuid, uuid, bigint, integer),
  public.api_key_usage(uuid, integer)
from public, anon;

grant execute on function
  public.create_api_key(uuid, text, boolean, uuid[], text[], timestamptz),
  public.update_api_key(uuid, timestamptz, text, boolean, uuid[], text[], timestamptz),
  public.replace_api_key(uuid, boolean, timestamptz),
  public.end_api_key(uuid),
  public.list_api_keys(uuid),
  public.api_key_log(uuid, uuid, bigint, integer),
  public.api_key_usage(uuid, integer)
to authenticated;
