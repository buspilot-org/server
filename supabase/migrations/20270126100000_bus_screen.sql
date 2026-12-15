-- Bus screens (server#269): a screen that belongs to one bus (a car's
-- centre screen, or a tablet fixed in the bus) signs in once as that bus.
-- At the start of a shift, the driver taps their name in today's crew list
-- (buspilot-org/vehicle-app#137), and the screen runs the shift for them.
--
-- The bus account
--   An Auth user of its own per screen, made by the bus-screen Edge
--   Function when the screen redeems a one-time code that Office issued
--   (issue_bus_screen_code). It has the staff role "driver" at its operator
--   and its bus in driver_vehicle, so reading the bus's trips works as for a
--   driver, in the database (the inlined staff checks of route_access and
--   trip_instance_access, 20270118100000_trip_access_speed.sql) and in the
--   engine's live API and vehicle check.
--
--   It is never staff otherwise: private.staff_has_role, and with it
--   has_role, is_staff, can_edit, can_drive and every action that checks
--   them, is false for a bus account (private.bus_account, kept for the life
--   of the Auth user). So a bus account cannot start, join or end a shift as
--   itself, submit checklists, book vehicles, write trips or read the
--   operator's tables through their staff policies. It reads the operator's
--   routes and its own bus's trips (with the map, not as staff), and acts only
--   through the bus_* functions below, for a driver of its own bus.
--
--   Revoking (revoke_bus_screen) or replacing it (a new code redeemed)
--   deletes the Auth user: its sessions and refresh tokens go with it.
--
-- Shifts for a picked driver
--   bus_start_shift, bus_submit_checklist, bus_record_shift_check and
--   bus_end_shift run the existing functions (start_shift, submit_checklist,
--   record_shift_check, end_shift) as the picked driver
--   (private.bus_act_as sets the request's JWT subject for the call), on the
--   bus's own vehicle and with the screen's fixed tracking device ID. So the
--   rules are the same as on the driver's phone: the driver must be allowed
--   to drive the bus (can_drive), checklists and the alcohol gate apply, and
--   the records name the driver. The shift notes that it was started on the
--   bus screen (shift.bus_screen).
--
-- Positions
--   Each screen has one fixed tracking device ID ("bps-" + 32 hex), used for
--   every shift as a shift phone's ID is. The engine matches it to the open
--   shift as for any phone; nothing changes there.

-- -----------------------------------------------------------------------------
-- Tables
-- -----------------------------------------------------------------------------

-- Every Auth user that is (or was) a bus account. Never deleted while the
-- user exists: a bus account stays no staff even after its screen is gone.
create table private.bus_account (
  user_id uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

comment on table private.bus_account is
  'Auth users made for bus screens (server#269): never staff (private.staff_has_role is false for them).';

-- The screen of a bus: its account and its fixed tracking device ID. One
-- per bus.
create table public.bus_screen (
  user_id uuid primary key references private.bus_account (user_id) on delete cascade,
  operator_id uuid not null,
  vehicle_id uuid not null,
  device_id text not null unique check (private.is_tracking_device_id(device_id) and device_id like 'bps-%'),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (operator_id, vehicle_id),
  foreign key (operator_id, user_id) references public.staff_role (operator_id, user_id) on delete cascade,
  foreign key (operator_id, vehicle_id) references public.vehicle (operator_id, id) on delete cascade
);

create index bus_screen_operator_id_idx on public.bus_screen (operator_id);

comment on table public.bus_screen is
  'The signed-in screen of a bus (server#269): its bus account and its fixed tracking device ID. Owners and editors see them in Office.';

alter table public.bus_screen enable row level security;

create policy "editors read bus screens" on public.bus_screen
  for select to authenticated
  using (private.can_edit(operator_id));

create policy "a bus screen reads itself" on public.bus_screen
  for select to authenticated
  using (user_id = (select auth.uid()));

revoke all on public.bus_screen from anon, authenticated;
grant select on public.bus_screen to authenticated;

-- Support's writes are logged, as on every table with operator data
-- (20270108100000_support_access.sql).
create trigger z_support_change after insert or update or delete on public.bus_screen
  for each row execute function private.log_support_change('user_id');

-- A screen that goes (its bus or its staff role deleted, or revoked) takes
-- its account with it, so no bus account is left signed in without a bus.
create function private.bus_screen_delete_account()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from auth.users u
   where u.id = old.user_id
     and exists (select 1 from private.bus_account b where b.user_id = u.id);
  return null;
end
$$;

revoke execute on function private.bus_screen_delete_account() from public;

create trigger bus_screen_delete_account
  after delete on public.bus_screen
  for each row execute function private.bus_screen_delete_account();

-- One-time sign-in codes, stored hashed. One open code per bus.
create table private.bus_screen_code (
  code_hash text primary key,
  operator_id uuid not null,
  vehicle_id uuid not null,
  created_by uuid references auth.users (id) on delete set null,
  expires_at timestamptz not null,
  unique (vehicle_id),
  foreign key (operator_id, vehicle_id) references public.vehicle (operator_id, id) on delete cascade
);

-- Started on the bus screen (the driver picked their name there).
alter table public.shift add column bus_screen boolean not null default false;

-- -----------------------------------------------------------------------------
-- A bus account is never staff
-- -----------------------------------------------------------------------------

create or replace function private.is_bus_account(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from private.bus_account b where b.user_id = p_user_id)
$$;

revoke execute on function private.is_bus_account(uuid) from public;

-- As in 20270108100000_support_access.sql, and false for a bus account.
create or replace function private.staff_has_role(p_operator_id uuid, p_roles public.staff_role_kind[])
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.staff_role sr
    where sr.operator_id = p_operator_id
      and sr.user_id = (select auth.uid())
      and sr.role = any (p_roles)
      and not exists (select 1 from private.bus_account b where b.user_id = sr.user_id)
  )
$$;

-- As in 20270108100000_support_access.sql, and false for a bus account.
create or replace function private.can_book(p_operator_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.staff_role sr
     where sr.operator_id = p_operator_id
       and sr.user_id = (select auth.uid())
       and (sr.role in ('owner', 'editor') or sr.can_book)
       and not exists (select 1 from private.review_account ra where ra.user_id = sr.user_id)
       and not exists (select 1 from private.bus_account b where b.user_id = sr.user_id)
  )
  or (private.is_support_agent() and private.support_access_open(p_operator_id))
$$;

-- Reading trips. route_access and trip_instance_access write the staff check
-- out on staff_role (20270118100000_trip_access_speed.sql), so a bus account
-- counts as staff there: route_access gives it every route of its operator
-- (3, as for a driver; nothing writes on route level 3). trip_instance_access
-- gives it its own bus's trips at level 2 (see below), not 3: writing trips
-- (the trip_instance policies, save_live_trip: staff_trip_access; planned
-- stops and audiences: level 3) stays refused, as staff_trip_access is false
-- for it (has_role). stop_access and can_see_operator use is_staff and treat
-- it as anyone else. The engine's live API does the same
-- (engine/src/live/access.ts). As in 20270118100000_trip_access_speed.sql,
-- with the bus screen added:
create or replace function private.trip_instance_access(p_trip_instance_id uuid)
returns smallint
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v record;
  v_level smallint := 0;
  v_can_see_map boolean;
begin
  select ti.operator_id, ti.kind, ti.trip_id, ti.route_id, ti.vehicle_id, ti.visible_until,
         r.active as route_active,
         coalesce(r.visibility, o.default_visibility) as visibility,
         -- private.is_staff(ti.operator_id), written out (see above).
         v_uid is not null and (
           exists (select 1 from public.staff_role sr
                    where sr.operator_id = ti.operator_id and sr.user_id = v_uid
                      and sr.role = any ('{owner,editor,driver}'::public.staff_role_kind[]))
           or (exists (select 1 from private.support_agent sa where sa.user_id = v_uid)
               and exists (select 1 from public.support_access a
                            where a.operator_id = ti.operator_id and a.ended_at is null and a.valid_until > now()))
         ) as staff,
         -- The device's audiences on the route (route_access), in the same query.
         case when v_uid is not null and ti.route_id is not null then (
           select bool_or(ar.can_see_map)
             from public.audience_route ar
             join public.membership m on m.audience_id = ar.audience_id
            where ar.route_id = ti.route_id and m.device_id = v_uid and m.revoked_at is null)
         end as route_can_see_map
    into v
    from public.trip_instance ti
    left join public.route r on r.id = ti.route_id
    left join public.operator o on o.id = r.operator_id
   where ti.id = p_trip_instance_id;

  if not found then
    return 0;
  end if;

  -- A bus screen (server#269): the trips of its own bus, and trips with no
  -- bus, with the map (2), never as staff (3), so it can write none of them
  -- (the write checks are staff_trip_access and level 3).
  if v.staff and exists (select 1 from public.bus_screen s where s.user_id = v_uid and s.operator_id = v.operator_id) then
    return case
      when coalesce(v.vehicle_id, (select t.vehicle_id from public.trip t where t.id = v.trip_id)) is null
        or private.drives_vehicle(v.operator_id, coalesce(v.vehicle_id, (select t.vehicle_id from public.trip t where t.id = v.trip_id)))
      then 2 else 0 end;
  end if;

  if v.staff then
    return case when private.staff_trip_access(v.operator_id, v.vehicle_id, v.trip_id) then 3 else 0 end;
  end if;

  if v.visible_until is not null and v.visible_until <= now() then
    return 0;
  end if;

  -- route_access for someone who is not staff of the operator.
  if v.route_id is not null and v.route_active then
    if v.visibility = 'public' then
      v_level := 2;
    elsif v.route_can_see_map is not null then
      v_level := case when v.route_can_see_map and v.visibility = 'invited_map' then 2 else 1 end;
    end if;
  end if;

  if v.kind = 'live' and v_uid is not null then
    select bool_or(tia.can_see_map)
      into v_can_see_map
      from public.trip_instance_audience tia
      join public.membership m on m.audience_id = tia.audience_id
     where tia.trip_instance_id = p_trip_instance_id
       and m.device_id = v_uid
       and m.revoked_at is null;
    if v_can_see_map is not null then
      -- A route with visibility invited_eta never shows the map to riders,
      -- whatever the trip's audiences say (as for audience_route).
      v_level := greatest(v_level, case when v_can_see_map and v.visibility is distinct from 'invited_eta' then 2 else 1 end);
    end if;
  end if;

  return v_level;
end;
$$;

-- A bus account's only staff role: "driver" at its bus's operator, never
-- booking vehicles.
create function private.staff_role_bus_account_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from private.bus_account b where b.user_id = new.user_id)
     and (new.role <> 'driver' or new.can_book
          or exists (select 1 from public.staff_role sr
                      where sr.user_id = new.user_id and sr.operator_id <> new.operator_id)) then
    raise exception 'a bus account can only be a driver of its own operator'
      using errcode = '42501';
  end if;
  return new;
end
$$;

revoke execute on function private.staff_role_bus_account_check() from public;

create trigger staff_role_bus_account_check
  before insert or update on public.staff_role
  for each row execute function private.staff_role_bus_account_check();

-- A bus account drives only its own bus.
create function private.driver_vehicle_bus_account_check()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from private.bus_account b where b.user_id = new.user_id)
     and not exists (select 1 from public.bus_screen s
                      where s.user_id = new.user_id and s.operator_id = new.operator_id
                        and s.vehicle_id = new.vehicle_id) then
    raise exception 'a bus account drives only its own bus' using errcode = '42501';
  end if;
  return new;
end
$$;

revoke execute on function private.driver_vehicle_bus_account_check() from public;

create trigger driver_vehicle_bus_account_check
  before insert or update on public.driver_vehicle
  for each row execute function private.driver_vehicle_bus_account_check();

-- Office's staff list leaves bus accounts out (they are shown with their
-- bus). As in 20270115100000_names_cleanup.sql otherwise.
create or replace function public.list_staff(p_operator_id uuid)
returns table (
  user_id uuid,
  role public.staff_role_kind,
  display_name text,
  email text,
  is_me boolean,
  signed_in boolean,
  added_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_role public.staff_role_kind;
begin
  select sr.role into v_role
    from public.staff_role sr
   where sr.operator_id = p_operator_id
     and sr.user_id = v_uid
     and not private.is_bus_account(v_uid);
  if v_role is null then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;

  return query
  with rows as (
    select sr.user_id,
           sr.role,
           sr.created_at,
           u.email::text as email,
           sr.user_id = v_uid as me,
           sr.seen_at is not null as active_here,
           sp.display_name as own_name
      from public.staff_role sr
      join auth.users u on u.id = sr.user_id
      left join public.staff_profile sp on sp.user_id = sr.user_id
     where sr.operator_id = p_operator_id
       and (v_role in ('owner', 'editor') or sr.user_id = v_uid)
       and not exists (select 1 from private.bus_account b where b.user_id = sr.user_id)
  ), shown as (
    select r.*,
           case when r.me or r.active_here then r.own_name end as name
      from rows r
  )
  select s.user_id,
         s.role,
         s.name,
         case when v_role = 'owner' or s.me then s.email end,
         s.me,
         case when v_role = 'owner' then s.active_here end,
         s.created_at
    from shown s
   order by array_position(array['owner', 'editor', 'driver']::public.staff_role_kind[], s.role),
            s.name nulls last,
            s.created_at,
            s.user_id;
end;
$$;

-- -----------------------------------------------------------------------------
-- Office: issue a code, revoke a screen
-- -----------------------------------------------------------------------------

create function private.bus_screen_code_hash(p_code text)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(extensions.digest(upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g')), 'sha256'), 'hex')
$$;

revoke execute on function private.bus_screen_code_hash(text) from public;

-- A one-time code (12 letters and digits, shown as XXXX-XXXX-XXXX) for a
-- bus's screen, valid for 30 minutes. A new code replaces the bus's open
-- one. Owners and editors.
create function public.issue_bus_screen_code(p_vehicle_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_vehicle record;
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_bytes bytea := extensions.gen_random_bytes(12);
  v_code text := '';
  v_expires timestamptz := now() + interval '30 minutes';
begin
  select v.id, v.operator_id, v.active into v_vehicle from public.vehicle v where v.id = p_vehicle_id;
  -- Real owners and editors only: an account made with support access would
  -- outlive the support grant (revoking is open to support too).
  if not found or not private.staff_has_role(v_vehicle.operator_id, '{owner,editor}') then
    raise exception 'vehicle not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if not v_vehicle.active then
    raise exception 'vehicle is not active' using errcode = 'invalid_parameter_value';
  end if;
  -- 32 symbols: 5 bits of each random byte, 60 bits in all.
  for i in 0 .. 11 loop
    v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, i) % 32) + 1, 1);
  end loop;

  delete from private.bus_screen_code c where c.vehicle_id = p_vehicle_id;
  insert into private.bus_screen_code (code_hash, operator_id, vehicle_id, created_by, expires_at)
  values (private.bus_screen_code_hash(v_code), v_vehicle.operator_id, p_vehicle_id, (select auth.uid()), v_expires);

  return jsonb_build_object(
    'code', substr(v_code, 1, 4) || '-' || substr(v_code, 5, 4) || '-' || substr(v_code, 9, 4),
    'expires_at', v_expires
  );
end;
$$;

comment on function public.issue_bus_screen_code(uuid) is
  'A one-time code for the bus''s screen to sign in as the bus (server#269), valid 30 minutes; replaces the bus''s open code. Owners and editors (not support).';

revoke execute on function public.issue_bus_screen_code(uuid) from public, anon;
grant execute on function public.issue_bus_screen_code(uuid) to authenticated;

-- Signs the bus's screen out for good: deletes its account (sessions and
-- refresh tokens with it) and the bus's open code. Owners and editors.
create function public.revoke_bus_screen(p_vehicle_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_operator uuid;
  v_user uuid;
begin
  select v.operator_id into v_operator from public.vehicle v where v.id = p_vehicle_id;
  if v_operator is null or not private.can_edit(v_operator) then
    raise exception 'vehicle not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  delete from private.bus_screen_code c where c.vehicle_id = p_vehicle_id;
  select s.user_id into v_user from public.bus_screen s where s.vehicle_id = p_vehicle_id;
  if v_user is null then
    return jsonb_build_object('status', 'none');
  end if;
  -- Its open shift (if any) stays: the driver ends it on their phone, or an
  -- editor in Office; the engine ends idle shifts.
  delete from auth.users u where u.id = v_user and exists (select 1 from private.bus_account b where b.user_id = u.id);
  return jsonb_build_object('status', 'revoked');
end;
$$;

revoke execute on function public.revoke_bus_screen(uuid) from public, anon;
grant execute on function public.revoke_bus_screen(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- The bus-screen Edge Function (service role only)
-- -----------------------------------------------------------------------------

-- Takes a code (once): the bus it is for, or nothing if it is unknown,
-- used or expired.
create function public.claim_bus_screen_code(p_code text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_code private.bus_screen_code;
begin
  delete from private.bus_screen_code c
   where c.code_hash = private.bus_screen_code_hash(p_code)
  returning * into v_code;
  if v_code.code_hash is null or v_code.expires_at <= now() then
    return null;
  end if;
  return jsonb_build_object(
    'operator_id', v_code.operator_id,
    'vehicle_id', v_code.vehicle_id,
    'created_by', v_code.created_by
  );
end;
$$;

revoke execute on function public.claim_bus_screen_code(text) from public, anon, authenticated;
grant execute on function public.claim_bus_screen_code(text) to service_role;

-- Makes a new Auth user (made by the Edge Function, with no other role) the
-- bus's screen: a bus account, a driver of the operator who drives only this
-- bus, with a new fixed tracking device ID. The bus's previous screen
-- account is deleted.
create function public.attach_bus_screen(p_user_id uuid, p_vehicle_id uuid, p_created_by uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_vehicle record;
  v_old uuid;
  v_device text := 'bps-' || encode(extensions.gen_random_bytes(16), 'hex');
begin
  select v.id, v.operator_id, v.name, v.active into v_vehicle
    from public.vehicle v where v.id = p_vehicle_id for update;
  if not found or not v_vehicle.active then
    raise exception 'vehicle not found or not active' using errcode = 'invalid_parameter_value';
  end if;
  if not exists (select 1 from auth.users u where u.id = p_user_id and not u.is_anonymous)
     or exists (select 1 from public.staff_role sr where sr.user_id = p_user_id) then
    raise exception 'not a new account' using errcode = 'invalid_parameter_value';
  end if;

  select s.user_id into v_old from public.bus_screen s where s.vehicle_id = p_vehicle_id;
  if v_old is not null then
    delete from auth.users u where u.id = v_old and exists (select 1 from private.bus_account b where b.user_id = u.id);
  end if;

  insert into private.bus_account (user_id) values (p_user_id);
  insert into public.staff_role (operator_id, user_id, role) values (v_vehicle.operator_id, p_user_id, 'driver');
  insert into public.bus_screen (user_id, operator_id, vehicle_id, device_id, created_by)
  values (p_user_id, v_vehicle.operator_id, p_vehicle_id, v_device, p_created_by);
  insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values (v_vehicle.operator_id, p_user_id, p_vehicle_id);
  -- The device belongs to the operator from the start.
  insert into public.tracking_device (device_id, operator_id) values (v_device, v_vehicle.operator_id);

  return jsonb_build_object(
    'device_id', v_device,
    'vehicle', jsonb_build_object('id', v_vehicle.id, 'name', v_vehicle.name),
    'operator', (select jsonb_build_object('id', o.id, 'name', o.name) from public.operator o where o.id = v_vehicle.operator_id)
  );
end;
$$;

revoke execute on function public.attach_bus_screen(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.attach_bus_screen(uuid, uuid, uuid) to service_role;

-- -----------------------------------------------------------------------------
-- The bus screen's own functions
-- -----------------------------------------------------------------------------

-- The caller's screen; raises if the caller is not a bus screen.
create function private.my_bus_screen()
returns public.bus_screen
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v public.bus_screen;
begin
  select * into v from public.bus_screen s where s.user_id = (select auth.uid());
  if v.user_id is null then
    raise exception 'not a bus screen' using errcode = 'insufficient_privilege';
  end if;
  return v;
end;
$$;

revoke execute on function private.my_bus_screen() from public;

-- Runs the rest of the call as [p_user_id]: auth.uid() reads the request's
-- JWT subject. Only for the bus_* functions, after their own checks; set
-- for this transaction only, and put back by bus_act_end.
create function private.bus_act_as(p_user_id uuid)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_claims text := current_setting('request.jwt.claims', true);
begin
  perform set_config('request.jwt.claims',
    jsonb_set(coalesce(nullif(v_claims, '')::jsonb, '{}'::jsonb), '{sub}', to_jsonb(p_user_id::text))::text, true);
  perform set_config('request.jwt.claim.sub', p_user_id::text, true);
  return coalesce(v_claims, '');
end;
$$;

create function private.bus_act_end(p_claims text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform set_config('request.jwt.claims', p_claims, true);
  perform set_config('request.jwt.claim.sub', coalesce(nullif(p_claims, '')::jsonb ->> 'sub', ''), true);
end;
$$;

revoke execute on function private.bus_act_as(uuid) from public;
revoke execute on function private.bus_act_end(text) from public;

-- Today's crew of the bus: staff (not bus accounts) who may drive it
-- (private.can_drive for them): drivers who drive this bus, and owners and
-- editors planned on it today. Names only.
create function private.bus_crew(p_screen public.bus_screen)
returns table (user_id uuid, name text, planned_shift_id uuid, starts_at timestamptz, ends_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  with today as (
    select (now() at time zone o.timezone)::date as d from public.operator o where o.id = p_screen.operator_id
  ),
  planned as (
    select distinct on (ps.user_id) ps.user_id, ps.id, ps.starts_at, ps.ends_at
      from public.planned_shift ps, today
     where ps.operator_id = p_screen.operator_id and ps.vehicle_id = p_screen.vehicle_id
       and ps.service_date = today.d and ps.user_id is not null
     order by ps.user_id, ps.starts_at
  ),
  crew as (
    select sr.user_id
      from public.staff_role sr
     where sr.operator_id = p_screen.operator_id
       and not exists (select 1 from private.bus_account b where b.user_id = sr.user_id)
       and (
         (sr.role = 'driver' and exists (
            select 1 from public.driver_vehicle dv
             where dv.operator_id = sr.operator_id and dv.user_id = sr.user_id and dv.vehicle_id = p_screen.vehicle_id))
         or (sr.role in ('owner', 'editor') and exists (select 1 from planned p where p.user_id = sr.user_id))
       )
  )
  select c.user_id, private.staff_display_name(c.user_id), p.id, p.starts_at, p.ends_at
    from crew c
    left join planned p on p.user_id = c.user_id
$$;

revoke execute on function private.bus_crew(public.bus_screen) from public;

-- What the bus screen shows: its bus, today's crew and the bus's open shift.
create function public.bus_screen_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_screen public.bus_screen := private.my_bus_screen();
  v_open uuid;
begin
  select s.id into v_open from public.shift s where s.vehicle_id = v_screen.vehicle_id and s.ended_at is null;
  return jsonb_build_object(
    'device_id', v_screen.device_id,
    'vehicle', (select jsonb_build_object('id', v.id, 'name', v.name, 'sign_in_required', v.sign_in_required, 'active', v.active)
                  from public.vehicle v where v.id = v_screen.vehicle_id),
    'operator', (select jsonb_build_object('id', o.id, 'name', o.name, 'timezone', o.timezone)
                   from public.operator o where o.id = v_screen.operator_id),
    'crew', coalesce((
      select jsonb_agg(jsonb_build_object(
               'user_id', c.user_id, 'name', c.name,
               'planned_shift_id', c.planned_shift_id, 'starts_at', c.starts_at, 'ends_at', c.ends_at)
             order by c.starts_at nulls last, c.name nulls last, c.user_id)
        from private.bus_crew(v_screen) c), '[]'::jsonb),
    'open_shift', case when v_open is null then null
                       else private.shift_json(v_open) || private.open_shift_json(v_open) end
  );
end;
$$;

revoke execute on function public.bus_screen_status() from public, anon;
grant execute on function public.bus_screen_status() to authenticated;

-- The bus's checklists (all moments), with their items, as Crew reads them.
create function public.bus_checklists()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with s as (select * from private.my_bus_screen())
  select coalesce(jsonb_agg(
           to_jsonb(c)
           || jsonb_build_object(
                'checklist_item', coalesce((select jsonb_agg(to_jsonb(i) order by i.position, i.id)
                                              from public.checklist_item i where i.checklist_id = c.id), '[]'::jsonb),
                'checklist_vehicle', coalesce((select jsonb_agg(jsonb_build_object('vehicle_id', cv.vehicle_id))
                                                 from public.checklist_vehicle cv where cv.checklist_id = c.id), '[]'::jsonb))
           order by c.sort_order, c.id), '[]'::jsonb)
    from public.checklist c, s
   where c.operator_id = s.operator_id
     and c.active
     and (
       not exists (select 1 from public.checklist_vehicle cv where cv.checklist_id = c.id)
       or exists (select 1 from public.checklist_vehicle cv where cv.checklist_id = c.id and cv.vehicle_id = s.vehicle_id)
     )
$$;

revoke execute on function public.bus_checklists() from public, anon;
grant execute on function public.bus_checklists() to authenticated;

-- The picked driver must be in today's crew of the bus.
create function private.bus_crew_member(p_screen public.bus_screen, p_user_id uuid)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_user_id is null or not exists (select 1 from private.bus_crew(p_screen) c where c.user_id = p_user_id) then
    raise exception 'not in this bus''s crew today' using errcode = 'insufficient_privilege';
  end if;
end;
$$;

revoke execute on function private.bus_crew_member(public.bus_screen, uuid) from public;

-- The driver of the bus's open shift: who started it, or if they left it,
-- the crew's driver who joined first and is still on it (else an assistant).
create function private.bus_shift_driver(p_screen public.bus_screen, p_shift_id uuid)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_driver uuid;
begin
  select c.user_id into v_driver
    from public.shift s
    join public.shift_crew c on c.shift_id = s.id and c.left_at is null
   where s.id = p_shift_id and s.vehicle_id = p_screen.vehicle_id and s.ended_at is null
   order by c.user_id is distinct from s.started_by, c.role <> 'driver', c.joined_at, c.user_id
   limit 1;
  if v_driver is null then
    raise exception 'not an open shift of this bus' using errcode = 'insufficient_privilege';
  end if;
  return v_driver;
end;
$$;

revoke execute on function private.bus_shift_driver(public.bus_screen, uuid) from public;

-- start_shift for the picked driver, on this bus, with the screen's device.
create function public.bus_start_shift(p_user_id uuid, p_planned_shift_id uuid default null, p_takeover boolean default false)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_screen public.bus_screen := private.my_bus_screen();
  v_claims text;
  v_result jsonb;
begin
  perform private.bus_crew_member(v_screen, p_user_id);
  v_claims := private.bus_act_as(p_user_id);
  v_result := public.start_shift(v_screen.vehicle_id, v_screen.device_id, p_planned_shift_id, p_takeover);
  perform private.bus_act_end(v_claims);
  if v_result ->> 'status' = 'started' then
    update public.shift set bus_screen = true where id = (v_result -> 'shift' ->> 'id')::uuid;
  end if;
  return v_result;
end;
$$;

revoke execute on function public.bus_start_shift(uuid, uuid, boolean) from public, anon;
grant execute on function public.bus_start_shift(uuid, uuid, boolean) to authenticated;

-- submit_checklist for the picked driver (before the shift) or the open
-- shift's driver, on this bus, with the screen's device.
create function public.bus_submit_checklist(
  p_user_id uuid,
  p_checklist_id uuid,
  p_answers jsonb,
  p_shift_id uuid default null,
  p_trip_instance_id uuid default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_screen public.bus_screen := private.my_bus_screen();
  v_claims text;
  v_result jsonb;
begin
  if p_shift_id is not null then
    if p_user_id is distinct from private.bus_shift_driver(v_screen, p_shift_id) then
      raise exception 'not the driver of this shift' using errcode = 'insufficient_privilege';
    end if;
  else
    perform private.bus_crew_member(v_screen, p_user_id);
  end if;
  v_claims := private.bus_act_as(p_user_id);
  v_result := public.submit_checklist(p_checklist_id, v_screen.vehicle_id, p_answers, p_shift_id, p_trip_instance_id, v_screen.device_id);
  perform private.bus_act_end(v_claims);
  return v_result;
end;
$$;

revoke execute on function public.bus_submit_checklist(uuid, uuid, jsonb, uuid, uuid) from public, anon;
grant execute on function public.bus_submit_checklist(uuid, uuid, jsonb, uuid, uuid) to authenticated;

-- record_shift_check for the open shift of this bus, as its driver
-- (bus_shift_driver).
create function public.bus_record_shift_check(p_shift_id uuid, p_result jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_screen public.bus_screen := private.my_bus_screen();
  v_driver uuid := private.bus_shift_driver(v_screen, p_shift_id);
  v_claims text;
  v_result jsonb;
begin
  v_claims := private.bus_act_as(v_driver);
  v_result := public.record_shift_check(p_shift_id, p_result);
  perform private.bus_act_end(v_claims);
  return v_result;
end;
$$;

revoke execute on function public.bus_record_shift_check(uuid, jsonb) from public, anon;
grant execute on function public.bus_record_shift_check(uuid, jsonb) to authenticated;

-- end_shift for the open shift of this bus, as its driver (bus_shift_driver).
create function public.bus_end_shift(p_shift_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_screen public.bus_screen := private.my_bus_screen();
  v_driver uuid := private.bus_shift_driver(v_screen, p_shift_id);
  v_claims text;
  v_result jsonb;
begin
  v_claims := private.bus_act_as(v_driver);
  v_result := public.end_shift(p_shift_id);
  perform private.bus_act_end(v_claims);
  return v_result;
end;
$$;

revoke execute on function public.bus_end_shift(uuid) from public, anon;
grant execute on function public.bus_end_shift(uuid) to authenticated;
