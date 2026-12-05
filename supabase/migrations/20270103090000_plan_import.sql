-- The plan of imported operators (server#176).
--
-- The gtfs service creates each imported operator with plan 'import'
-- (gtfs/src/apply.ts). The plans migration (server#165) made a plan for every
-- operator.plan value present when it ran, so a database that already had
-- imported operators (the hosted one) has an 'import' plan with everything
-- allowed, and a fresh one (local, CI, self-hosted) has none: there, the
-- first import broke on operator_plan_fkey. Same plan everywhere now.
--
-- Everything allowed, as on the hosted database: imported operators have no
-- vehicles or staff, so no limit would apply to them anyway.

insert into public.plan (key, name, entitlements, sort_order)
values ('import', '{"ja": "取り込み", "en": "Imported"}', private.unlimited_entitlements(), 1000)
on conflict (key) do update set name = excluded.name;
