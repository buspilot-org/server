-- Short codes: the only public address of a public stop or route
-- (buspilot-org/server#70).
--
-- Design: internal/concept/public-web.md, "QR codes in public places". A
-- printed QR code holds buspilot.org/s/<code> (stop) or buspilot.org/r/<code>
-- (route), with no operator name in the path:
--
-- - a code is 7 characters of lowercase Crockford base32 without i l o u
--   (0-9 a-h j k m n p-t v-z: 32 characters, 35 bits), random, unique across
--   all operators and never reused (rows are never deleted; a deleted route,
--   stop or operator leaves a tombstone);
-- - every public route and every stop a public route serves has one active
--   code, created when it becomes public (triggers below) or when Office
--   makes a printed sheet for it; renames, slug changes and timetable
--   changes keep it, and so does a route that is private for a while;
-- - nobody chooses or edits a code; editors can only revoke one and get a
--   new one (revoke_public_code), which ends the printed sheets with the
--   old code;
-- - a code resolves only while its route is public (a stop: while an active
--   public route serves it) and the code is not revoked.
--
-- Stop and route slugs (20261209100000_public_links) stay as internal,
-- staff-facing names; the readable engine endpoints are deprecated.

-- -----------------------------------------------------------------------------
-- Table
-- -----------------------------------------------------------------------------

create table public.public_code (
  code text primary key check (code ~ '^[0-9a-hjkmnp-tv-z]{7}$'),
  kind text not null check (kind in ('route', 'stop')),
  -- Null once the operator, route or stop is deleted: the code stays as a
  -- tombstone so it is never issued again. (operator_id is cleared by a
  -- trigger before the operator is deleted, not by a foreign key action:
  -- that could run after the route's and fail on a code created in the
  -- same transaction.)
  operator_id uuid,
  route_id uuid references public.route (id) on delete set null,
  stop_id uuid references public.stop (id) on delete set null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  check (case kind when 'route' then stop_id is null else route_id is null end)
);

-- One active code per route and per stop.
create unique index public_code_route_active_idx on public.public_code (route_id)
  where route_id is not null and revoked_at is null;
create unique index public_code_stop_active_idx on public.public_code (stop_id)
  where stop_id is not null and revoked_at is null;
create index public_code_route_id_idx on public.public_code (route_id) where route_id is not null;
create index public_code_stop_id_idx on public.public_code (stop_id) where stop_id is not null;
create index public_code_operator_id_idx on public.public_code (operator_id);

comment on table public.public_code is
  'Short codes of public routes and stops: buspilot.org/r/<code>, buspilot.org/s/<code>. Random, global, never reused; one active code per route and stop. Written by triggers and revoke_public_code only.';
comment on column public.public_code.revoked_at is
  'Set when an editor revoked the code (revoke_public_code); a revoked code answers "not found" for good.';

alter table public.public_code enable row level security;
revoke all on public.public_code from anon, authenticated;
grant select on public.public_code to authenticated;

-- Never reused: a code row is never deleted and its code and kind never
-- change (also not by the service role or the owner).
create function private.public_code_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'short codes are never deleted (revoke instead)' using errcode = 'restrict_violation';
  end if;
  raise exception 'a short code cannot be changed (revoke instead)' using errcode = 'restrict_violation';
end;
$$;

create trigger public_code_immutable
  before delete or update of code, kind on public.public_code
  for each row execute function private.public_code_immutable();

-- Staff read their codes (Office shows and prints them).
create policy "staff read public codes" on public.public_code
  for select to authenticated using (private.is_staff(operator_id));

create function private.public_code_tombstone()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.public_code c set operator_id = null where c.operator_id = old.id;
  return old;
end;
$$;

create trigger public_code_tombstone
  before delete on public.operator
  for each row execute function private.public_code_tombstone();

-- -----------------------------------------------------------------------------
-- Generation
-- -----------------------------------------------------------------------------

-- 7 random characters from the code alphabet (256 is a multiple of 32, so
-- every character is equally likely).
create function private.generate_public_code()
returns text
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_alphabet constant text := '0123456789abcdefghjkmnpqrstvwxyz';  -- 32 characters
  v_bytes bytea := extensions.gen_random_bytes(7);
  v_code text := '';
begin
  for i in 0..6 loop
    v_code := v_code || substr(v_alphabet, get_byte(v_bytes, i) % 32 + 1, 1);
  end loop;
  return v_code;
end;
$$;

create function private.active_public_code(p_kind text, p_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select c.code
    from public.public_code c
   where c.revoked_at is null
     and (case p_kind when 'route' then c.route_id else c.stop_id end) = p_id
$$;

create function private.lock_public_code(p_kind text, p_id uuid)
returns void
language sql
volatile
set search_path = ''
as $$
  select pg_advisory_xact_lock(hashtextextended('public_code:' || p_kind || ':' || p_id::text, 0))
$$;

-- The active code of a route (p_kind 'route') or stop ('stop'), created if
-- there is none. Collision-safe: a code that exists (active, revoked or a
-- tombstone) is never taken again; another random one is drawn. Null if
-- the route or stop does not exist.
create function private.ensure_public_code(p_kind text, p_id uuid)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_operator_id uuid;
  v_code text;
  v_inserted text;
begin
  if p_kind = 'route' then
    select r.operator_id into v_operator_id from public.route r where r.id = p_id;
  elsif p_kind = 'stop' then
    select s.operator_id into v_operator_id from public.stop s where s.id = p_id;
  else
    raise exception 'unknown kind %', p_kind using errcode = 'invalid_parameter_value';
  end if;
  if v_operator_id is null then
    return null;
  end if;

  -- Most calls find the code: no lock then (bulk changes would otherwise
  -- hold one advisory lock per stop until commit).
  v_code := private.active_public_code(p_kind, p_id);
  if v_code is not null then
    return v_code;
  end if;

  -- One code per route or stop, also when two transactions ask at once
  -- (the partial unique indexes back this up).
  perform private.lock_public_code(p_kind, p_id);
  v_code := private.active_public_code(p_kind, p_id);
  if v_code is not null then
    return v_code;
  end if;

  loop
    insert into public.public_code (code, kind, operator_id, route_id, stop_id)
    values (private.generate_public_code(), p_kind, v_operator_id,
            case p_kind when 'route' then p_id end,
            case p_kind when 'stop' then p_id end)
    on conflict (code) do nothing
    returning code into v_inserted;
    exit when v_inserted is not null;
  end loop;
  return v_inserted;
end;
$$;

-- Codes for a public route and every stop it serves (does nothing while
-- the route is not public).
create function private.ensure_public_codes_of_route(p_route_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_stop_id uuid;
begin
  if not private.route_is_public(p_route_id) then
    return;
  end if;
  perform private.ensure_public_code('route', p_route_id);
  for v_stop_id in
    select distinct ps.stop_id
      from public.pattern_stop ps
      join public.trip_pattern p on p.id = ps.pattern_id
     where p.route_id = p_route_id
     order by ps.stop_id
  loop
    perform private.ensure_public_code('stop', v_stop_id);
  end loop;
end;
$$;

-- -----------------------------------------------------------------------------
-- Triggers: a route or stop becomes public
-- -----------------------------------------------------------------------------

-- A route is inserted public, made public or active again, or its
-- operator's default visibility becomes public.
create function private.public_codes_on_route()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_route_id uuid;
begin
  if tg_table_name = 'route' then
    perform private.ensure_public_codes_of_route(new.id);
  else
    for v_route_id in
      select r.id from public.route r
       where r.operator_id = new.id and r.visibility is null and r.active
       order by r.id
    loop
      perform private.ensure_public_codes_of_route(v_route_id);
    end loop;
  end if;
  return null;
end;
$$;

-- visibility null: the operator's default decides (checked inside).
create trigger public_codes
  after insert on public.route
  for each row
  when (new.active and (new.visibility is null or new.visibility = 'public'))
  execute function private.public_codes_on_route();

-- Only on a real change, so saving a route form does not walk its stops.
create trigger public_codes_update
  after update of active, visibility on public.route
  for each row
  when ((old.active is distinct from new.active or old.visibility is distinct from new.visibility)
        and new.active and (new.visibility is null or new.visibility = 'public'))
  execute function private.public_codes_on_route();

create trigger public_codes
  after update of default_visibility on public.operator
  for each row
  when (old.default_visibility is distinct from new.default_visibility and new.default_visibility = 'public')
  execute function private.public_codes_on_route();

-- A public route starts serving a stop: a pattern stop is added or changed,
-- or a pattern moves to a public route.
create function private.public_codes_on_pattern()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_route_id uuid;
begin
  if tg_table_name = 'pattern_stop' then
    select p.route_id into v_route_id from public.trip_pattern p where p.id = new.pattern_id;
    if v_route_id is not null and private.route_is_public(v_route_id) then
      perform private.ensure_public_code('stop', new.stop_id);
    end if;
  else
    perform private.ensure_public_codes_of_route(new.route_id);
  end if;
  return null;
end;
$$;

create trigger public_codes
  after insert or update of stop_id, pattern_id on public.pattern_stop
  for each row execute function private.public_codes_on_pattern();

-- pattern_stop's foreign key to stop is deferred, so an import may insert
-- the pattern stop before its stop; the stop then gets its code here.
create function private.public_codes_on_stop()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if cardinality(private.public_routes_of_stop(new.id)) > 0 then
    perform private.ensure_public_code('stop', new.id);
  end if;
  return null;
end;
$$;

create trigger public_codes
  after insert on public.stop
  for each row execute function private.public_codes_on_stop();

create trigger public_codes
  after update of route_id on public.trip_pattern
  for each row
  when (old.route_id is distinct from new.route_id)
  execute function private.public_codes_on_pattern();

-- -----------------------------------------------------------------------------
-- Backfill: every route that is public now, and its stops
-- -----------------------------------------------------------------------------

do $$
declare
  v_route_id uuid;
begin
  for v_route_id in select r.id from public.route r order by r.operator_id, r.sort_order, r.id loop
    perform private.ensure_public_codes_of_route(v_route_id);
  end loop;
end;
$$;

-- -----------------------------------------------------------------------------
-- Resolving a code (rider app)
-- -----------------------------------------------------------------------------

-- Resolves buspilot.org/r/<code> or /s/<code> (the code, any letter case).
-- Returns one row while the code is active and its route is public (a
-- stop: while an active public route serves it), else no row, whether the
-- code is unknown, revoked, private, inactive or deleted. `route_ids`: for
-- a route its own id, for a stop the public routes serving it (the rider
-- app adds these with join_public_route). Anyone may call it (anon too).
create function public.resolve_public_code(p_code text)
returns table (kind text, id uuid, operator_id uuid, code text, route_ids uuid[])
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_row public.public_code;
  v_routes uuid[];
begin
  select c.* into v_row
    from public.public_code c
   where c.code = lower(btrim(p_code))
     and c.revoked_at is null;
  if v_row.code is null then
    return;
  end if;

  if v_row.kind = 'route' then
    if v_row.route_id is null or not private.route_is_public(v_row.route_id) then
      return;
    end if;
    return query select 'route'::text, v_row.route_id, v_row.operator_id, v_row.code, array[v_row.route_id];
  else
    if v_row.stop_id is null then
      return;
    end if;
    v_routes := private.public_routes_of_stop(v_row.stop_id);
    if cardinality(v_routes) = 0 then
      return;
    end if;
    return query select 'stop'::text, v_row.stop_id, v_row.operator_id, v_row.code, v_routes;
  end if;
end;
$$;

comment on function public.resolve_public_code(text) is
  'Resolves buspilot.org/r/<code> or /s/<code> to the public route or stop (kind, id, operator, code, public route IDs); no row if unknown, revoked or not public.';

revoke execute on function public.resolve_public_code(text) from public;
grant execute on function public.resolve_public_code(text) to anon, authenticated;

comment on function public.resolve_public_link(text, text, text) is
  'Deprecated (server#70): public links use short codes, see resolve_public_code. Resolves /r/<operator>/<route> or /s/<operator>/<stop> (current or earlier slugs), only for public routes and their stops.';

-- -----------------------------------------------------------------------------
-- Revoking a code (Office)
-- -----------------------------------------------------------------------------

-- An editor retires a code (e.g. a sheet was put up in the wrong place):
-- the code answers "not found" from now on, for good, and the route or stop
-- gets a new code, which is returned. Printed sheets with the old code
-- stop working; Office prints new ones. Returns null if the route or stop
-- no longer exists. An unknown code, one of another operator, or one that
-- is already revoked raises 'not found' (no difference is revealed).
create function public.revoke_public_code(p_code text)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_row public.public_code;
begin
  select c.* into v_row from public.public_code c where c.code = lower(btrim(p_code)) for update;
  if v_row.code is null or v_row.revoked_at is not null or v_row.operator_id is null
     or not private.can_edit(v_row.operator_id) then
    raise exception 'code not found' using errcode = 'no_data_found';
  end if;

  -- Before revoking: a sheet inserted at the same time either gets the old
  -- code before this (and is retired with it) or waits and gets the new one.
  if coalesce(v_row.route_id, v_row.stop_id) is not null then
    perform private.lock_public_code(v_row.kind, coalesce(v_row.route_id, v_row.stop_id));
  end if;

  update public.public_code c set revoked_at = now() where c.code = v_row.code;
  return private.ensure_public_code(v_row.kind, coalesce(v_row.route_id, v_row.stop_id));
end;
$$;

comment on function public.revoke_public_code(text) is
  'Editors: retires a short code for good and returns the new code of its route or stop (null if that was deleted).';

revoke execute on function public.revoke_public_code(text) from public, anon;
grant execute on function public.revoke_public_code(text) to authenticated;

-- -----------------------------------------------------------------------------
-- Printed sheets link to the code
-- -----------------------------------------------------------------------------

-- The code a sheet was printed with: buspilot.org/r|s/<code>?src=<sheet id>.
-- Set on insert (the active code, created if the route or stop has none
-- yet); a later revoke leaves the sheet on the old code, which then answers
-- "not found", so Office can show the sheet as retired.
alter table public.print_sheet add column code text references public.public_code (code);

create function private.print_sheet_code()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.code := private.ensure_public_code(
    case when new.route_id is not null then 'route' else 'stop' end,
    coalesce(new.route_id, new.stop_id));
  -- An unknown route or stop leaves it null: row-level security (another
  -- operator's route, 42501) or the not-null constraint (23502) then
  -- refuses the row. A statement that fails rolls back a code created
  -- here as well.
  return new;
end;
$$;

create trigger print_sheet_code
  before insert on public.print_sheet
  for each row execute function private.print_sheet_code();

update public.print_sheet ps
   set code = private.ensure_public_code(
     case when ps.route_id is not null then 'route' else 'stop' end,
     coalesce(ps.route_id, ps.stop_id))
 where ps.code is null;

alter table public.print_sheet alter column code set not null;

create index print_sheet_code_idx on public.print_sheet (code);

comment on column public.print_sheet.code is
  'The short code the sheet was printed with (set on insert, never changed). Revoked: the sheet no longer works.';
comment on table public.print_sheet is
  'A printed QR sheet for a public route or stop; its link is buspilot.org/r|s/<code>?src=<id>, so scans can be counted per sheet.';

-- -----------------------------------------------------------------------------
-- Change notifications for the engine (20261127100000_live_api.sql)
-- -----------------------------------------------------------------------------

create trigger notify_live_change
  after insert or update or delete or truncate on public.public_code
  for each statement execute function private.notify_live_change();

revoke execute on all functions in schema private from public;
-- The default of print_sheet.id runs with the inserting editor's rights.
grant execute on function private.generate_sheet_id() to authenticated;
