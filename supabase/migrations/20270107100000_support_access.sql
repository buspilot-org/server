-- Managed mode (server#189, internal#66): an operator's owner lets Buspilot
-- support edit in Office for 7 or 30 days. Decided 2026-12-05:
--
-- * Buspilot support only (no partners yet). Support accounts are normal
--   users listed in private.support_agent, kept by the team with direct SQL;
--   they never use the service role.
-- * A grant (public.support_access) is always time-limited: 7 or 30 days.
--   Only owners grant and end it; a new grant ends the open one. Support
--   cannot grant, extend or widen its own access (no direct writes).
-- * While a grant is open, private.has_role() counts the support account as
--   an editor of that operator (so can_edit and is_staff), never as owner:
--   no staff, plan/billing, pauses or deleting the operator. Editors may also
--   drive; support may not: it is never crew of a shift, never starts one and
--   records no crew checks (support_crew_guard triggers). The staff list
--   (list_staff, names and emails) stays closed to support.
-- * What support creates during a grant stays when it ends, like any edit
--   (for example an invite code or a bus phone ID); the log shows it.
-- * Every write by a support account to the operator's data is logged in
--   public.support_change (table, action, row, changed columns; not the
--   contents). Owners read it. Engine and rider tables are left out.

-- -----------------------------------------------------------------------------
-- Support accounts and grants
-- -----------------------------------------------------------------------------

create table private.support_agent (
  user_id uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now()
);

comment on table private.support_agent is
  'Buspilot support accounts (server#189). Kept by the team with direct SQL. A support account edits an operator only while that operator''s owner has an open grant in public.support_access.';

create table public.support_access (
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null references public.operator (id) on delete cascade,
  granted_by uuid references auth.users (id) on delete set null,
  granted_at timestamptz not null default now(),
  valid_until timestamptz not null,
  ended_at timestamptz,
  ended_by uuid references auth.users (id) on delete set null,
  constraint support_access_period check (valid_until > granted_at),
  constraint support_access_end check (ended_at is null or ended_at >= granted_at)
);

create index support_access_operator_idx on public.support_access (operator_id, granted_at desc);
-- Open grants (not ended), for the rights check on every policy.
create index support_access_open_idx on public.support_access (operator_id, valid_until) where ended_at is null;

comment on table public.support_access is
  'Grants of Buspilot support access to an operator (server#189): who granted it, until when, and who ended it early. Owners grant and end them with grant_support_access() / end_support_access(); staff read them. Kept as history.';

alter table public.support_access enable row level security;

create function private.is_support_agent()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from private.support_agent sa where sa.user_id = (select auth.uid()))
$$;

-- Whether the operator has an open grant now.
create function private.support_access_open(p_operator_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.support_access a
     where a.operator_id = p_operator_id and a.ended_at is null and a.valid_until > now()
  )
$$;

-- -----------------------------------------------------------------------------
-- Rights: a support account with an open grant is an editor
-- -----------------------------------------------------------------------------

-- The caller's own staff role only (has_role before managed mode).
create function private.staff_has_role(p_operator_id uuid, p_roles public.staff_role_kind[])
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
  )
$$;

create or replace function private.has_role(p_operator_id uuid, p_roles public.staff_role_kind[])
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.staff_has_role(p_operator_id, p_roles)
  or ('editor' = any (p_roles)
      and private.is_support_agent()
      and private.support_access_open(p_operator_id))
$$;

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
  )
  or (private.is_support_agent() and private.support_access_open(p_operator_id))
$$;

-- The staff list (who works here, with the names the operator gave) stays
-- closed to support: only real owners and editors read others' roles.
alter policy "own roles and roles of operators one edits" on public.staff_role
  using (user_id = (select auth.uid()) or private.staff_has_role(operator_id, '{owner,editor}'));

-- Staff (owners, editors, drivers) see the grants, so Office can show the
-- banner; support sees the grants it works under.
create policy support_access_select on public.support_access
  for select to authenticated
  using (private.is_staff(operator_id));

-- Support is never crew: refuse a shift, crew row, crew check or checklist
-- record for a support account that is not staff of the operator. Covers
-- every path (start_shift, join_shift, record_shift_check, submit_checklist,
-- direct writes). TG_ARGV[0]: the user column.
create function private.support_crew_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (to_jsonb(new) ->> tg_argv[0])::uuid;
begin
  if v_user is not null
     and exists (select 1 from private.support_agent sa where sa.user_id = v_user)
     and not exists (select 1 from public.staff_role sr where sr.operator_id = new.operator_id and sr.user_id = v_user) then
    raise exception 'Buspilot support cannot drive or be crew' using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;

create trigger support_crew_guard before insert or update of user_id on public.shift_crew
  for each row execute function private.support_crew_guard('user_id');
create trigger support_crew_guard before insert or update of started_by on public.shift
  for each row execute function private.support_crew_guard('started_by');
create trigger support_crew_guard before insert or update of checked_by on public.shift_check
  for each row execute function private.support_crew_guard('checked_by');
create trigger support_crew_guard before insert or update of user_id on public.checklist_record
  for each row execute function private.support_crew_guard('user_id');

-- -----------------------------------------------------------------------------
-- Granting and ending (owners only)
-- -----------------------------------------------------------------------------

-- Only a real owner (a staff_role row): never support, which is never owner.
create function public.grant_support_access(p_operator_id uuid, p_days integer)
returns public.support_access
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.support_access;
begin
  if not private.is_owner(p_operator_id) then
    raise exception 'only owners let support help' using errcode = 'insufficient_privilege';
  end if;
  if p_days is null or p_days not in (7, 30) then
    raise exception 'support access is for 7 or 30 days' using errcode = 'invalid_parameter_value';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('support_access:' || p_operator_id::text, 0));
  update public.support_access a
     set ended_at = now(), ended_by = (select auth.uid())
   where a.operator_id = p_operator_id and a.ended_at is null and a.valid_until > now();
  insert into public.support_access (operator_id, granted_by, valid_until)
  values (p_operator_id, (select auth.uid()), now() + make_interval(days => p_days))
  returning * into v_row;
  return v_row;
end;
$$;

comment on function public.grant_support_access(uuid, integer) is
  'Owners let Buspilot support edit the operator for 7 or 30 days (server#189). Ends an open grant first, so granting again starts a new period.';

create function public.end_support_access(p_operator_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_n integer;
begin
  if not private.is_owner(p_operator_id) then
    raise exception 'only owners end support access' using errcode = 'insufficient_privilege';
  end if;
  update public.support_access a
     set ended_at = now(), ended_by = (select auth.uid())
   where a.operator_id = p_operator_id and a.ended_at is null and a.valid_until > now();
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

comment on function public.end_support_access(uuid) is
  'Owners end Buspilot support access to the operator now (server#189). Returns the number of grants ended (0 or 1).';

-- For a support account: the operators it may edit now, and until when.
create function public.my_support_operators()
returns table (operator_id uuid, valid_until timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select a.operator_id, max(a.valid_until)
    from public.support_access a
   where private.is_support_agent() and a.ended_at is null and a.valid_until > now()
   group by a.operator_id
$$;

comment on function public.my_support_operators() is
  'For a Buspilot support account (server#189): the operators with an open grant and when it ends. Empty for everyone else.';

-- -----------------------------------------------------------------------------
-- Log of support's changes
-- -----------------------------------------------------------------------------

create table public.support_change (
  id bigint generated always as identity primary key,
  operator_id uuid not null references public.operator (id) on delete cascade,
  user_id uuid references auth.users (id) on delete set null,
  changed_at timestamptz not null default now(),
  table_name text not null,
  action text not null check (action in ('insert', 'update', 'delete')),
  row_id text,
  columns text[]
);

create index support_change_operator_idx on public.support_change (operator_id, changed_at desc);

comment on table public.support_change is
  'Writes by Buspilot support accounts to an operator''s data (server#189): table, action, row id (primary key values, comma-separated) and, for updates, the changed columns. Not the contents. Owners read it.';

alter table public.support_change enable row level security;

create policy support_change_select on public.support_change
  for select to authenticated
  using (private.is_owner(operator_id));

-- AFTER trigger on the operator's tables. TG_ARGV[0]: the primary key
-- columns, comma-separated. Writes by anyone but a support account (the
-- engine, staff, the team) return at once.
create function private.log_support_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_new jsonb;
  v_old jsonb;
  v_row jsonb;
  v_operator uuid;
  v_columns text[];
begin
  if (select auth.uid()) is null or not private.is_support_agent() then
    return null;
  end if;
  v_new := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  v_old := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  v_row := coalesce(v_new, v_old);
  v_operator := (case when tg_table_name = 'operator' then v_row ->> 'id' else v_row ->> 'operator_id' end)::uuid;
  if v_operator is null then
    return null;
  end if;
  if tg_op = 'UPDATE' then
    select array_agg(k order by k) into v_columns
      from jsonb_object_keys(v_new) k
     where v_new -> k is distinct from v_old -> k;
    if v_columns is null then
      return null;
    end if;
  end if;
  insert into public.support_change (operator_id, user_id, table_name, action, row_id, columns)
  values (
    v_operator, (select auth.uid()), tg_table_name, lower(tg_op),
    (select string_agg(v_row ->> c, ',' order by ord)
       from unnest(string_to_array(tg_argv[0], ',')) with ordinality as pk(c, ord)),
    v_columns
  );
  return null;
end;
$$;

-- Every public table with operator data, except tables only the engine,
-- riders or these functions write.
do $$
declare
  r record;
begin
  for r in
    select c.oid::regclass as tbl, c.relname,
           (select string_agg(a.attname, ',' order by array_position(i.indkey::int2[], a.attnum))
              from pg_index i
              join pg_attribute a on a.attrelid = c.oid and a.attnum = any (i.indkey)
             where i.indrelid = c.oid and i.indisprimary) as pk
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r'
       and (c.relname = 'operator'
            or exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'operator_id' and not a.attisdropped))
       and c.relname not in (
         'support_access', 'support_change',
         -- engine
         'recent_position', 'vehicle_state', 'stop_event', 'trip_track', 'vehicle_event', 'alert_delivery',
         -- riders
         'subscription', 'subscription_route', 'follow_notice', 'boarding_event'
       )
  loop
    execute format(
      'create trigger z_support_change after insert or update or delete on %s for each row execute function private.log_support_change(%L)',
      r.tbl, coalesce(r.pk, 'id'));
  end loop;
end;
$$;

-- -----------------------------------------------------------------------------
-- Grants
-- -----------------------------------------------------------------------------

revoke all on table public.support_access from anon, authenticated;
grant select on table public.support_access to authenticated;
grant all on table public.support_access to service_role;

revoke all on table public.support_change from anon, authenticated;
grant select on table public.support_change to authenticated;
grant all on table public.support_change to service_role;

revoke execute on function private.is_support_agent() from public;
revoke execute on function private.support_access_open(uuid) from public;
revoke execute on function private.log_support_change() from public;
revoke execute on function private.support_crew_guard() from public;
-- Used in the staff_role policy, like has_role.
revoke execute on function private.staff_has_role(uuid, public.staff_role_kind[]) from public;
grant execute on function private.staff_has_role(uuid, public.staff_role_kind[]) to anon, authenticated;

revoke execute on function public.grant_support_access(uuid, integer) from public, anon;
grant execute on function public.grant_support_access(uuid, integer) to authenticated;
revoke execute on function public.end_support_access(uuid) from public, anon;
grant execute on function public.end_support_access(uuid) to authenticated;
revoke execute on function public.my_support_operators() from public, anon;
grant execute on function public.my_support_operators() to authenticated, service_role;
