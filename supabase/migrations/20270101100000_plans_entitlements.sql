-- Plans and entitlements, not enforced yet (server#165).
--
-- The hook that plan limits hang on (billing concept, phase 1, private
-- repository buspilot-org/internal, concept/billing-and-accounts.md). No
-- billing code: the open code only knows plans, overrides and a function
-- that says what an operator may use. Who pays, payments and trials belong to
-- the private billing module, which writes plan and override values here
-- with the service role.
--
-- * public.plan: one row per plan with its default entitlements.
--   operator.plan (since the first migration, default 'demo') now
--   references it.
-- * public.operator_entitlement_override: per operator and key, for pilots,
--   special contracts and extra buses. Written only by the service role.
-- * public.operator_entitlements(operator_id): the effective entitlements,
--   for staff of the operator, the service role and direct connections
--   (the engine).
-- * private.billing_setting.enforce_limits: off by default. While it is
--   off, and always for plan 'demo', every operator gets everything. A
--   self-hosted installation never needs to touch it; the hosted service
--   turns it on at the public launch. Until then every feature is
--   available to every operator (decided 2026-11-30).
--
-- Nothing checks the entitlements yet: RLS, Office, the engine and the
-- start RPCs follow once limits are enforced.
--
-- Entitlement keys (private.entitlement_keys() is the one place to add
-- one). Adding a key: the same migration adds it to every plan row.
-- Removing a key: the same migration removes it from every plan row and
-- deletes its overrides, or the check constraints (which pg_dump restores
-- with the rows) would refuse the old data on a restore.
--
--   key                     kind     meaning
--   max_vehicles            limit    vehicles that count (null = unlimited)
--   scheduled_routes        boolean  routes with a timetable, not only
--                                    one-off trips
--   active_days_per_month   limit    days with a trip per month (null =
--                                    unlimited)
--   fleet_features          boolean  mileage, track history, planning
--   gtfs_publishing         boolean  publish a public GTFS-JP feed (export
--                                    of own data is in every plan)
--   compliance              boolean  compliance pack (audit log export,
--                                    security sheet, SSO later)
--   public_api              boolean  the public API (internal#64)
--
-- A limit is a non-negative integer or JSON null for unlimited.

-- -----------------------------------------------------------------------------
-- Entitlement keys and their validation
-- -----------------------------------------------------------------------------

create function private.entitlement_keys()
returns table (key text, kind text)
language sql
immutable
set search_path = ''
as $$
  values
    ('max_vehicles', 'limit'),
    ('scheduled_routes', 'boolean'),
    ('active_days_per_month', 'limit'),
    ('fleet_features', 'boolean'),
    ('gtfs_publishing', 'boolean'),
    ('compliance', 'boolean'),
    ('public_api', 'boolean')
$$;

comment on function private.entitlement_keys() is
  'The entitlement keys and their kind (boolean, or limit: non-negative integer or null for unlimited), server#165. The one place to add a key.';

-- True when value is a valid value for the entitlement key.
create function private.entitlement_value_valid(p_key text, p_value jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce((
    select case k.kind
      when 'boolean' then jsonb_typeof(p_value) = 'boolean'
      -- A plain integer as written (not 1.0 or 1e2), so readers can cast
      -- it with ::integer; at most 9 digits fits an integer.
      when 'limit' then jsonb_typeof(p_value) = 'null'
        or (jsonb_typeof(p_value) = 'number' and p_value::text ~ '^(0|[1-9][0-9]{0,8})$')
    end
    from private.entitlement_keys() k
    where k.key = p_key
  ), false)
$$;

-- True for a complete set of entitlements: an object with exactly the known
-- keys, each with a valid value.
create function private.entitlements_valid(p_value jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  -- case: jsonb_each only on an object (and/or may evaluate in any order);
  -- coalesce: an empty object has no keys (array_agg gives null).
  select case when jsonb_typeof(p_value) = 'object' then
    coalesce((select array_agg(e.key order by e.key) from jsonb_each(p_value) e), '{}')
      = (select array_agg(k.key order by k.key) from private.entitlement_keys() k)
    and not exists (
      select 1 from jsonb_each(p_value) e
      where not private.entitlement_value_valid(e.key, e.value)
    )
  else false end
$$;

-- Everything: every boolean true, every limit null.
create function private.unlimited_entitlements()
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_object_agg(
    k.key,
    case k.kind when 'boolean' then 'true'::jsonb else 'null'::jsonb end
  )
  from private.entitlement_keys() k
$$;

-- Helpers for constraints and the function below, not for the apps.
revoke execute on function private.entitlement_keys() from public;
revoke execute on function private.entitlement_value_valid(text, jsonb) from public;
revoke execute on function private.entitlements_valid(jsonb) from public;
revoke execute on function private.unlimited_entitlements() from public;

-- -----------------------------------------------------------------------------
-- Plans
-- -----------------------------------------------------------------------------

create table public.plan (
  key text primary key check (key ~ '^[a-z][a-z0-9_]{0,63}$'),
  name jsonb not null check (private.is_i18n_text(name)),
  entitlements jsonb not null
    constraint plan_entitlements_valid check (private.entitlements_valid(entitlements)),
  sort_order integer not null default 0
);

comment on table public.plan is
  'Plans and their default entitlements (server#165). Prices live in the billing module, not here. Readable by everyone; written only by migrations, the service role or SQL by the operator of the service.';
comment on column public.plan.entitlements is
  'Default entitlements: every key of private.entitlement_keys(), booleans and limits (null = unlimited).';

alter table public.plan enable row level security;

revoke insert, update, delete on public.plan from anon, authenticated;
grant select on public.plan to anon, authenticated;

-- Plans and their limits are public information, like the pricing page.
create policy "everyone reads plans" on public.plan
  for select to anon, authenticated
  using (true);

-- Defaults follow the pricing hypotheses of 2026-12-04 (internal,
-- concept/business-model.md, "Pricing proposal"). Changing them is a data
-- change in a later migration. Weekend-only, day-pass and region plans are
-- added with the keys they need.
insert into public.plan (key, name, entitlements, sort_order) values
  ('demo', '{"ja": "デモ", "en": "Demo"}',
    private.unlimited_entitlements(), 0),
  ('free', '{"ja": "フリー", "en": "Free"}',
    '{"max_vehicles": 1, "scheduled_routes": false, "active_days_per_month": 8,
      "fleet_features": false, "gtfs_publishing": false, "compliance": false, "public_api": false}', 10),
  ('small', '{"ja": "スモール", "en": "Small"}',
    '{"max_vehicles": 3, "scheduled_routes": true, "active_days_per_month": null,
      "fleet_features": false, "gtfs_publishing": false, "compliance": false, "public_api": false}', 20),
  ('medium', '{"ja": "ミディアム", "en": "Medium"}',
    '{"max_vehicles": 10, "scheduled_routes": true, "active_days_per_month": null,
      "fleet_features": true, "gtfs_publishing": false, "compliance": false, "public_api": false}', 30),
  ('large', '{"ja": "ラージ", "en": "Large"}',
    '{"max_vehicles": null, "scheduled_routes": true, "active_days_per_month": null,
      "fleet_features": true, "gtfs_publishing": false, "compliance": true, "public_api": true}', 40),
  ('public_transport', '{"ja": "公共交通", "en": "Public transport"}',
    '{"max_vehicles": null, "scheduled_routes": true, "active_days_per_month": null,
      "fleet_features": true, "gtfs_publishing": true, "compliance": false, "public_api": false}', 50);

-- operator.plan has been free text since the first migration. Any value
-- other than the plans above (none expected) is kept as a plan of its own
-- with everything (it stays unlimited when limits are turned on, like
-- demo), so nobody loses a feature by this migration. A value that cannot
-- be a plan key becomes demo.
update public.operator set plan = 'demo' where plan !~ '^[a-z][a-z0-9_]{0,63}$';

insert into public.plan (key, name, entitlements, sort_order)
select distinct o.plan, jsonb_build_object('en', o.plan), private.unlimited_entitlements(), 1000
  from public.operator o
 where not exists (select 1 from public.plan p where p.key = o.plan);

alter table public.operator
  add constraint operator_plan_fkey foreign key (plan) references public.plan (key) on update cascade;

-- -----------------------------------------------------------------------------
-- Overrides
-- -----------------------------------------------------------------------------

create table public.operator_entitlement_override (
  operator_id uuid not null references public.operator (id) on delete cascade,
  key text not null,
  value jsonb not null,
  -- Why, for the Buspilot team: "pilot until March", "two extra buses".
  reason text not null constraint operator_entitlement_override_reason_size
    check (char_length(reason) between 1 and 500),
  -- Null: no end. From this time on the plan default applies again.
  valid_until timestamptz,
  -- Who set it (a name or team account, not personal contact data).
  set_by text constraint operator_entitlement_override_set_by_size
    check (char_length(set_by) <= 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (operator_id, key),
  constraint operator_entitlement_override_value_valid
    check (private.entitlement_value_valid(key, value))
);

comment on table public.operator_entitlement_override is
  'Entitlements that differ from the operator''s plan (server#165): pilots, special contracts, extra buses. Written only by the service role (the Buspilot team''s tool, the billing module); not readable from the apps.';

create trigger set_updated_at before update on public.operator_entitlement_override
  for each row execute function private.set_updated_at();

alter table public.operator_entitlement_override enable row level security;

-- No policies: only the service role (bypasses RLS) reads and writes. Staff
-- see the effect through public.operator_entitlements().
revoke all on public.operator_entitlement_override from anon, authenticated;

-- -----------------------------------------------------------------------------
-- The switch
-- -----------------------------------------------------------------------------

create table private.billing_setting (
  id boolean primary key default true check (id),
  enforce_limits boolean not null default false,
  updated_at timestamptz not null default now()
);

comment on table private.billing_setting is
  'One row. enforce_limits false (default): every operator gets everything, whatever its plan (server#165). The hosted service turns it on at the public launch; self-hosted installations leave it off.';

revoke all on private.billing_setting from anon, authenticated;

insert into private.billing_setting (id, enforce_limits) values (true, false);

-- -----------------------------------------------------------------------------
-- Effective entitlements
-- -----------------------------------------------------------------------------

create function public.operator_entitlements(p_operator_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_plan text;
  v_defaults jsonb;
  v_enforced boolean;
  v_overrides jsonb;
begin
  -- A request from the apps (anon or authenticated JWT) must come from
  -- staff of the operator. The service role and direct connections (the
  -- engine) may ask for any operator. private.is_app_write() reads the JWT
  -- role, which a security definer function keeps.
  if private.is_app_write() and not private.is_staff(p_operator_id) then
    raise exception 'not staff of this operator' using errcode = 'insufficient_privilege';
  end if;

  select o.plan, p.entitlements into v_plan, v_defaults
    from public.operator o
    join public.plan p on p.key = o.plan
   where o.id = p_operator_id;

  if not found then
    return null;
  end if;

  select coalesce(bool_or(s.enforce_limits), false) into v_enforced
    from private.billing_setting s;

  if not v_enforced or v_plan = 'demo' then
    return jsonb_build_object(
      'plan', v_plan,
      'limited', false,
      'entitlements', private.unlimited_entitlements()
    );
  end if;

  -- Only known keys: a key removed from private.entitlement_keys() later
  -- must not come back through an old override.
  select coalesce(jsonb_object_agg(x.key, x.value), '{}') into v_overrides
    from public.operator_entitlement_override x
    join private.entitlement_keys() k on k.key = x.key
   where x.operator_id = p_operator_id
     and (x.valid_until is null or x.valid_until > now());

  return jsonb_build_object(
    'plan', v_plan,
    'limited', true,
    'entitlements', v_defaults || v_overrides
  );
end;
$$;

comment on function public.operator_entitlements(uuid) is
  'Effective entitlements of an operator (server#165): {"plan", "limited", "entitlements"}. limited false means everything is allowed (limits not enforced, or plan demo). Null for an unknown operator. For staff of the operator, the service role and direct connections.';

revoke execute on function public.operator_entitlements(uuid) from public, anon;
grant execute on function public.operator_entitlements(uuid) to authenticated, service_role;
