-- Plans and entitlements (server#165, 20270101100000_plans_entitlements.sql):
-- the plan rows and their validation, operator.plan referencing a plan,
-- the switch off (everything for everyone) and on, plan demo always
-- unlimited, overrides (valid, expired, invalid), who may call
-- public.operator_entitlements(), and that the apps cannot write plans,
-- overrides or the switch. Uses the demo operator from seed.sql (plan demo)
-- and a second operator on plan free made here.
begin;
create extension if not exists pgtap with schema extensions;
select plan(45);

-- An operator on plan free, its owner and driver, and someone else.
insert into public.operator (id, slug, name, plan) values
  ('e1650000-0000-4000-8000-000000000001', 'entitlements-free', '{"en": "Free"}', 'free');
insert into auth.users (id) values
  ('e1650000-0000-4000-8000-0000000000a1'),
  ('e1650000-0000-4000-8000-0000000000a2'),
  ('e1650000-0000-4000-8000-0000000000a3');
insert into public.staff_role (operator_id, user_id, role) values
  ('e1650000-0000-4000-8000-000000000001', 'e1650000-0000-4000-8000-0000000000a1', 'owner'),
  ('e1650000-0000-4000-8000-000000000001', 'e1650000-0000-4000-8000-0000000000a2', 'driver');

-- =============================================================================
-- Plans
-- =============================================================================

select set_eq(
  $$ select key from public.plan $$,
  array['demo', 'free', 'small', 'medium', 'large', 'public_transport', 'import'],
  'the six plans of the pricing proposal exist, and import for imported operators'
);
select lives_ok(
  $$ insert into public.operator (id, slug, name, source, plan)
     values ('e1650000-0000-4000-8000-000000000002', 'entitlements-import', '{"ja": "取り込み"}', 'import', 'import') $$,
  'the gtfs service can create an imported operator on plan import, also on a fresh database (server#176)'
);
select ok(
  (select bool_and(private.entitlements_valid(entitlements)) from public.plan),
  'every plan carries a complete, valid set of entitlements'
);
select is(
  (select entitlements from public.plan where key = 'demo'), private.unlimited_entitlements(),
  'demo has everything'
);
select is(
  (select entitlements from public.plan where key = 'free'),
  '{"max_vehicles": 1, "scheduled_routes": false, "active_days_per_month": 8, "history_days": 7, "fleet_features": false,
    "gtfs_publishing": false, "compliance": false, "public_api": false}'::jsonb,
  'free: one vehicle, one-off trips only, 8 days a month, 7 days of history'
);
select is(
  (select entitlements ->> 'fleet_features' from public.plan where key = 'medium'), 'true',
  'fleet features are included from Medium'
);

-- Validation of entitlement sets and values.
select is(
  private.entitlements_valid(private.unlimited_entitlements() - 'public_api'), false,
  'a set with a key missing is invalid'
);
select is(
  private.entitlements_valid(private.unlimited_entitlements() || '{"seats": 4}'), false,
  'a set with an unknown key is invalid'
);
select is(private.entitlement_value_valid('max_vehicles', '-1'), false, 'a negative limit is invalid');
select is(private.entitlement_value_valid('max_vehicles', '1.5'), false, 'a fractional limit is invalid');
select is(private.entitlement_value_valid('max_vehicles', '"3"'), false, 'a limit as a string is invalid');
select is(private.entitlement_value_valid('max_vehicles', 'null'), true, 'null is an unlimited limit');
select is(private.entitlement_value_valid('max_vehicles', '1.0'), false, 'a limit written as 1.0 is invalid (readers cast with ::integer)');
select is(private.entitlement_value_valid('max_vehicles', '1e2'), true, 'a limit written as 1e2 is stored as 100 and valid');
select is(private.entitlement_value_valid('max_vehicles', '10000000000'), false, 'a limit beyond an integer is invalid');
select is(private.entitlements_valid('{}'), false, 'an empty set is invalid');
select is(private.entitlements_valid('[]'), false, 'an array is not a set of entitlements');
select is(private.entitlement_value_valid('fleet_features', '1'), false, 'a boolean key needs true or false');
select is(private.entitlement_value_valid('seats', 'true'), false, 'an unknown key is invalid');

select throws_ok(
  $$ insert into public.plan (key, name, entitlements) values ('broken', '{"en": "Broken"}', '{"max_vehicles": 1}') $$,
  '23514', null,
  'a plan with an incomplete set of entitlements is refused'
);
select throws_ok(
  $$ update public.operator set plan = 'gold' where id = 'e1650000-0000-4000-8000-000000000001' $$,
  '23503', null,
  'operator.plan must be one of the plans'
);

-- =============================================================================
-- The switch off: everything for everyone
-- =============================================================================

select is(
  (select enforce_limits from private.billing_setting), false,
  'limits are not enforced by default'
);
select is(
  public.operator_entitlements('e1650000-0000-4000-8000-000000000001'),
  jsonb_build_object('plan', 'free', 'limited', false, 'entitlements', private.unlimited_entitlements()),
  'switch off: an operator on plan free gets everything'
);
select is(
  public.operator_entitlements('00000000-0000-4000-8000-000000000000'), null,
  'an unknown operator gives null'
);

-- =============================================================================
-- The switch on
-- =============================================================================

update private.billing_setting set enforce_limits = true;

select is(
  public.operator_entitlements('e1650000-0000-4000-8000-000000000001'),
  jsonb_build_object('plan', 'free', 'limited', true,
                     'entitlements', (select entitlements from public.plan where key = 'free')),
  'switch on: plan free gives its own limits'
);
select is(
  public.operator_entitlements('d0000000-0000-4000-8000-000000000001') -> 'limited', 'false'::jsonb,
  'switch on: plan demo stays unlimited'
);

-- Overrides.
insert into public.operator_entitlement_override (operator_id, key, value, reason, set_by) values
  ('e1650000-0000-4000-8000-000000000001', 'max_vehicles', '2', 'pilot: two buses', 'test');
insert into public.operator_entitlement_override (operator_id, key, value, reason, valid_until) values
  ('e1650000-0000-4000-8000-000000000001', 'scheduled_routes', 'true', 'ended pilot', now() - interval '1 day');
insert into public.operator_entitlement_override (operator_id, key, value, reason, valid_until) values
  ('e1650000-0000-4000-8000-000000000001', 'active_days_per_month', 'null', 'until next month', now() + interval '1 month');

select is(
  public.operator_entitlements('e1650000-0000-4000-8000-000000000001') #> '{entitlements,max_vehicles}', '2'::jsonb,
  'an override without end replaces the plan default'
);
select is(
  public.operator_entitlements('e1650000-0000-4000-8000-000000000001') #> '{entitlements,scheduled_routes}', 'false'::jsonb,
  'an expired override no longer applies'
);
select is(
  public.operator_entitlements('e1650000-0000-4000-8000-000000000001') #> '{entitlements,active_days_per_month}', 'null'::jsonb,
  'an override until a later date applies, also to make a limit unlimited'
);
select is(
  public.operator_entitlements('e1650000-0000-4000-8000-000000000001') #> '{entitlements,fleet_features}', 'false'::jsonb,
  'keys without an override keep the plan default'
);
select throws_ok(
  $$ insert into public.operator_entitlement_override (operator_id, key, value, reason)
     values ('e1650000-0000-4000-8000-000000000001', 'fleet_features', '"yes"', 'x') $$,
  '23514', null,
  'an override with an invalid value is refused'
);
select throws_ok(
  $$ insert into public.operator_entitlement_override (operator_id, key, value, reason)
     values ('e1650000-0000-4000-8000-000000000001', 'seats', '4', 'x') $$,
  '23514', null,
  'an override of an unknown key is refused'
);

-- =============================================================================
-- Who may ask, and no writes from the apps
-- =============================================================================

select ok(
  not has_function_privilege('anon', 'private.entitlements_valid(jsonb)', 'execute')
  and not has_function_privilege('authenticated', 'private.entitlement_value_valid(text, jsonb)', 'execute')
  and not has_function_privilege('authenticated', 'private.unlimited_entitlements()', 'execute')
  and not has_function_privilege('authenticated', 'private.entitlement_keys()', 'execute'),
  'the apps cannot call the private helpers'
);
select ok(
  has_function_privilege('service_role', 'public.operator_entitlements(uuid)', 'execute')
  and has_function_privilege('authenticated', 'public.operator_entitlements(uuid)', 'execute')
  and not has_function_privilege('anon', 'public.operator_entitlements(uuid)', 'execute'),
  'operator_entitlements: the service role and signed-in users may call it, anon not'
);

select set_config('request.jwt.claims', '{"role": "service_role"}', true);
select is(
  public.operator_entitlements('e1650000-0000-4000-8000-000000000001') ->> 'plan', 'free',
  'the service role may ask for any operator'
);

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1650000-0000-4000-8000-0000000000a2", "role": "authenticated"}', true);
select is(
  public.operator_entitlements('e1650000-0000-4000-8000-000000000001') #> '{entitlements,max_vehicles}', '2'::jsonb,
  'a driver of the operator may ask'
);

select set_config('request.jwt.claims', '{"sub": "e1650000-0000-4000-8000-0000000000a3", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.operator_entitlements('e1650000-0000-4000-8000-000000000001') $$,
  '42501', null,
  'someone who is not staff of the operator may not ask'
);

select set_config('request.jwt.claims', '{"sub": "e1650000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select is(
  (select count(*)::integer from public.plan), 7,
  'signed-in users read the plans'
);
select throws_ok(
  $$ update public.plan set entitlements = private.unlimited_entitlements() where key = 'free' $$,
  '42501', null,
  'an owner cannot change a plan'
);
select throws_ok(
  $$ select * from public.operator_entitlement_override $$,
  '42501', null,
  'an owner cannot read overrides directly'
);
select throws_ok(
  $$ insert into public.operator_entitlement_override (operator_id, key, value, reason)
     values ('e1650000-0000-4000-8000-000000000001', 'max_vehicles', 'null', 'self-service') $$,
  '42501', null,
  'an owner cannot give their operator an override'
);
select throws_ok(
  $$ update private.billing_setting set enforce_limits = false $$,
  '42501', null,
  'an owner cannot turn the switch off'
);
select throws_ok(
  $$ update public.operator set plan = 'large' where id = 'e1650000-0000-4000-8000-000000000001' $$,
  '42501', null,
  'an owner cannot change their operator''s plan'
);

reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role": "anon"}', true);
select throws_ok(
  $$ select public.operator_entitlements('e1650000-0000-4000-8000-000000000001') $$,
  '42501', null,
  'riders without an account (anon) may not ask'
);
select is(
  (select count(*)::integer from public.plan), 7,
  'riders without an account (anon) read the plans'
);

reset role;
select * from finish();
rollback;
