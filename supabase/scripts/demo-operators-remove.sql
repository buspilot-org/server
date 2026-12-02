-- Removes the two demo operators of demo-operators.sql (#81) again:
-- やまぶき自動車学校 and ホテルあさぎ神戸, with everything that belongs to
-- them (routes, stops, timetables, buses, notices, QR sheets, trip history,
-- rider follows of their routes) and their fictional staff accounts.
--
--   local:  psql "postgresql://postgres:postgres@127.0.0.1:55322/postgres" \
--             -v ON_ERROR_STOP=1 -f supabase/scripts/demo-operators-remove.sql
--   hosted: npx supabase db query --remote -f supabase/scripts/demo-operators-remove.sql
--           (the demo project linked; only with the maintainer's OK)
--
-- Their short codes stay behind as tombstones (never reused, by design):
-- a printed QR code then shows "not found". Safe to run again; running
-- demo-operators.sql afterwards makes both operators again, with new short
-- codes and new device IDs for the buses.

do $$
declare
  c_operators constant uuid[] := array[
    'd1000000-0000-4000-8000-000000000001',  -- yamabuki-driving-school
    'd2000000-0000-4000-8000-000000000001'   -- hotel-asagi-kobe
  ]::uuid[];
  v_operators int;
  v_users int;
begin
  -- Only our two operators: the fixed ID and the demo plan must both match.
  delete from public.operator o
   where o.id = any (c_operators) and o.plan = 'demo';
  get diagnostics v_operators = row_count;

  -- The fictional staff: fixed IDs on the .invalid addresses the script
  -- gave them. Deleted after the operators (an operator keeps its last
  -- owner). A user who also works for another operator stays.
  delete from auth.users u
   where u.id in (
           'd1000000-0000-4000-8000-000000000a01', 'd1000000-0000-4000-8000-000000000a02',
           'd1000000-0000-4000-8000-000000000a03', 'd2000000-0000-4000-8000-000000000a01',
           'd2000000-0000-4000-8000-000000000a02', 'd2000000-0000-4000-8000-000000000a03')
     and u.email like '%.invalid'
     and not exists (select 1 from public.staff_role sr where sr.user_id = u.id);
  get diagnostics v_users = row_count;

  raise notice 'Removed % demo operator(s) and % demo staff account(s).', v_operators, v_users;
end
$$;
