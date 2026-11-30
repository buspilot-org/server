-- App review account for Google Play (#64). Run ONLY on the demo project
-- (buspilot-demo); it refuses to run anywhere the demo operator is missing
-- (a local stack with seed.sql has it too, which is fine).
--
-- Before running: add the user in the dashboard (Authentication → Users →
-- Add user → Create new user) with the address below, a long random
-- password (keep it in the password manager and Play Console only) and
-- "Auto Confirm User" on.
--
-- Then run this file in the dashboard's SQL editor, or with
--   psql "$DEMO_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/scripts/play-review-account.sql
--
-- It makes the account a driver of the demo operator (Kitano Demo
-- International School), assigns it the demo bus that needs sign-in, and
-- lists it in private.review_account, the only accounts that may sign in
-- with a password. Safe to run again. To remove the account, delete the user
-- in the dashboard (its role and review entry go with it).

do $$
declare
  c_email constant text := 'play-review@buspilot.org';
  c_operator constant uuid := 'd0000000-0000-4000-8000-000000000001';
  c_operator_name constant text := 'Kitano Demo International School';
  v_user uuid;
  v_vehicle uuid;
  v_vehicle_name text;
  v_trips int;
begin
  if not exists (
    select 1 from public.operator o where o.id = c_operator and o.name ->> 'en' = c_operator_name
  ) then
    raise exception 'The demo operator % (%) is not here: run this only on the demo project.', c_operator_name, c_operator;
  end if;

  select u.id into v_user
    from auth.users u
   where lower(u.email) = c_email
     and not u.is_anonymous;
  if v_user is null then
    raise exception 'No user %: add it in the dashboard first (Authentication → Users → Add user, with a password, Auto Confirm User).', c_email;
  end if;
  if not exists (
    select 1 from auth.users u
     where u.id = v_user and u.encrypted_password is not null and u.encrypted_password <> ''
  ) then
    raise exception 'User % has no password: delete it and add it again with a password.', c_email;
  end if;
  if not exists (select 1 from auth.users u where u.id = v_user and u.email_confirmed_at is not null) then
    raise exception 'User % is not confirmed: delete it and add it again with Auto Confirm User on.', c_email;
  end if;

  -- A bus of the demo operator that needs sign-in, "Bus 2" if there is one.
  select v.id, v.name into v_vehicle, v_vehicle_name
    from public.vehicle v
   where v.operator_id = c_operator
     and v.active
     and v.sign_in_required
   order by (v.name = 'Bus 2') desc, v.name, v.id
   limit 1;
  if v_vehicle is null then
    raise exception 'The demo operator has no active bus that needs sign-in: add one in Office (Buses) first.';
  end if;

  -- Refuses (trigger) if the user already has another role anywhere.
  insert into private.review_account (user_id, operator_id)
  values (v_user, c_operator)
  on conflict (user_id) do update set operator_id = excluded.operator_id;

  insert into public.staff_role (operator_id, user_id, role, display_name)
  values (c_operator, v_user, 'driver', 'App review')
  on conflict (operator_id, user_id) do nothing;

  -- Exactly this bus, also when a later run picks another one.
  delete from public.driver_vehicle dv
   where dv.user_id = v_user and dv.vehicle_id <> v_vehicle;
  insert into public.driver_vehicle (operator_id, user_id, vehicle_id)
  values (c_operator, v_user, v_vehicle)
  on conflict do nothing;

  select count(*) into v_trips
    from public.trip t
   where t.operator_id = c_operator
     and (t.vehicle_id = v_vehicle or t.vehicle_id is null);

  raise notice 'Review account % is a driver of % with %; % trip(s) of the timetable for that bus or any bus.',
    c_email, c_operator_name, v_vehicle_name, v_trips;
end
$$;
