-- Removes the demo operator of demo-car-screen.sql (internal#85) again:
-- 皇居一周デモバス, with everything that belongs to it (route, stops,
-- timetable, the bus and its screen, planned shifts, trip history, rider
-- follows) and its fictional staff accounts.
--
--   local:  psql "postgresql://postgres:postgres@127.0.0.1:55322/postgres" \
--             -v ON_ERROR_STOP=1 -f supabase/scripts/demo-car-screen-remove.sql
--   hosted: npx supabase db query --remote -f supabase/scripts/demo-car-screen-remove.sql
--           (the demo project linked; only with the maintainer's OK)
--
-- The short codes of its route and stops stay behind as tombstones (never
-- reused, by design). Safe to run again; running demo-car-screen.sql
-- afterwards makes the operator again, with new short codes. A connected car
-- screen has to be connected again then.

do $$
declare
  v_bus_accounts uuid[];
  v_operators int;
  v_users int;
  v_buses int;
begin
  -- The bus's own sign-in accounts, made when a car screen connected: found
  -- through their staff role before the operator (and the role) goes.
  -- Deleting the operator removes them already (bus_screen goes with the
  -- staff role, and its trigger deletes the account); the delete below is a
  -- safety net, so count them here.
  select coalesce(array_agg(ba.user_id), '{}') into v_bus_accounts
    from private.bus_account ba
    join public.staff_role sr on sr.user_id = ba.user_id
   where sr.operator_id = 'd3000000-0000-4000-8000-000000000001';
  v_buses := cardinality(v_bus_accounts);

  -- Only this operator: the fixed ID and the demo plan must both match.
  delete from public.operator o
   where o.id = 'd3000000-0000-4000-8000-000000000001' and o.plan = 'demo';
  get diagnostics v_operators = row_count;

  -- The fictional staff: fixed IDs on the .invalid addresses the script
  -- gave them. A user who also works for another operator stays.
  delete from auth.users u
   where u.id in ('d3000000-0000-4000-8000-000000000a01', 'd3000000-0000-4000-8000-000000000a02')
     and u.email like '%.invalid'
     and not exists (select 1 from public.staff_role sr where sr.user_id = u.id);
  get diagnostics v_users = row_count;

  delete from auth.users u
   where u.id = any (v_bus_accounts)
     and exists (select 1 from private.bus_account ba where ba.user_id = u.id)
     and not exists (select 1 from public.staff_role sr where sr.user_id = u.id);

  raise notice 'Removed % demo operator(s), % demo staff account(s) and % bus screen account(s).',
    v_operators, v_users, v_buses;
end
$$;
