-- The log of support's changes (20270108100000_support_access.sql) gets
-- entries in three more cases, so that owners can follow the work better:
--
-- - An update that gives a row to another operator is logged for both
--   operators. Each owner sees it, with operator_id among the columns. An
--   update that changes a row's key is logged with the new and the old key.
-- - Late messages (20270304140000_late_messages.sql) have the log's trigger.
-- - Taking back the code for a bus screen that nobody has used yet is logged
--   by revoke_bus_screen, as remove_shared_phone does for its codes.

create or replace function private.log_support_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_new jsonb;
  v_old jsonb;
  v_key text := case when tg_table_name = 'operator' then 'id' else 'operator_id' end;
  v_columns text[];
begin
  if (select auth.uid()) is null or not private.is_support_agent() then
    return null;
  end if;
  v_new := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  v_old := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  if tg_op = 'UPDATE' then
    select array_agg(k order by k) into v_columns
      from jsonb_object_keys(v_new) k
     where v_new -> k is distinct from v_old -> k;
    if v_columns is null then
      return null;
    end if;
  end if;
  -- One entry, or two when the row changes its operator or its key: the
  -- second names what it was before.
  insert into public.support_change (operator_id, user_id, table_name, action, row_id, columns)
  select e.operator_id, (select auth.uid()), tg_table_name, lower(tg_op), e.row_id, v_columns
    from (
      select distinct on (r.data ->> v_key, k.row_id) r.n, (r.data ->> v_key)::uuid as operator_id, k.row_id
        from (values (1, coalesce(v_new, v_old)), (2, case when tg_op = 'UPDATE' then v_old end)) as r(n, data)
        cross join lateral (
          select string_agg(r.data ->> c, ',' order by ord) as row_id
            from unnest(string_to_array(tg_argv[0], ',')) with ordinality as pk(c, ord)) k
       where r.data ->> v_key is not null
       order by r.data ->> v_key, k.row_id, r.n
    ) e
   order by e.n;
  return null;
end;
$$;

create trigger z_support_change after insert or update or delete on public.late_message
  for each row execute function private.log_support_change('id');

comment on column public.support_change.row_id is
  'The primary key values of the row; for a bus screen code that was taken back, the vehicle''s ID.';

create or replace function public.revoke_bus_screen(p_vehicle_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_operator uuid;
  v_user uuid;
  v_code boolean;
begin
  select v.operator_id into v_operator from public.vehicle v where v.id = p_vehicle_id;
  if v_operator is null or not private.can_edit(v_operator) then
    raise exception 'vehicle not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  delete from private.bus_screen_code c where c.vehicle_id = p_vehicle_id;
  v_code := found;
  -- The codes' table has no support log trigger (it would name a private
  -- table), so support taking back a code is logged here. A code has no key
  -- to show: the entry names the vehicle.
  if v_code and private.is_support_agent() then
    insert into public.support_change (operator_id, user_id, table_name, action, row_id)
    values (v_operator, (select auth.uid()), 'bus_screen', 'delete', p_vehicle_id::text);
  end if;
  select s.user_id into v_user from public.bus_screen s where s.vehicle_id = p_vehicle_id;
  if v_user is null then
    return jsonb_build_object('status', 'none');
  end if;
  -- The account goes, and with it (bus_screen_delete_account) the screen's
  -- device: the bus's open shift (if any) stays, with its crew and trips,
  -- but no longer takes positions from the screen. The driver's phone or a
  -- new screen takes it over to track; the driver or an editor ends it, or
  -- the engine does.
  delete from auth.users u where u.id = v_user and exists (select 1 from private.bus_account b where b.user_id = u.id);
  return jsonb_build_object('status', 'revoked');
end;
$$;
