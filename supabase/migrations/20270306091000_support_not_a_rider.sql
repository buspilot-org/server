-- A support account (20270108100000_support_access.sql) helps an operator as
-- an editor. As it never drives, it is never a rider there either:
--
-- - It holds no membership of an audience, neither through an invite code nor
--   through an editor's change to a membership.
-- - It follows nothing at an operator that has let it in, because what it may
--   see there comes from the support access.
--
-- Somebody of the team who is on the operator's staff, or who rides with an
-- account of their own that is not a support account, is not affected.

create function private.support_rider_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_account uuid;
begin
  if tg_table_name = 'membership' then
    v_account := (to_jsonb(new) ->> 'device_id')::uuid;
  elsif private.support_access_open(new.operator_id) then
    -- Follows are written by the rider's own account. The jobs that keep
    -- follows in step with the timetable have none.
    v_account := (select auth.uid());
  end if;
  if v_account is not null
     and exists (select 1 from private.support_agent sa where sa.user_id = v_account)
     and not exists (select 1 from public.staff_role sr where sr.operator_id = new.operator_id and sr.user_id = v_account) then
    raise exception 'Buspilot support cannot join or follow as a rider' using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;
revoke execute on function private.support_rider_guard() from public;

-- Revoking a membership is always possible.
create trigger support_rider_guard before insert or update of device_id, operator_id, audience_id, revoked_at
  on public.membership for each row when (new.revoked_at is null)
  execute function private.support_rider_guard();
create trigger support_rider_guard before insert on public.subscription
  for each row execute function private.support_rider_guard();
create trigger support_rider_guard before insert on public.subscription_route
  for each row execute function private.support_rider_guard();

-- The memberships of a support account end when it is put on the support
-- list, and when it leaves the staff of the operator. Only a delete that has
-- something to delete: also an empty one makes drop_inaccessible_subscriptions
-- check the follows of everybody.
create function private.end_support_memberships(p_account uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ids uuid[];
begin
  if not exists (select 1 from private.support_agent sa where sa.user_id = p_account) then
    return;
  end if;
  select array_agg(m.id) into v_ids
    from public.membership m
   where m.device_id = p_account
     and not exists (select 1 from public.staff_role sr where sr.operator_id = m.operator_id and sr.user_id = p_account);
  if v_ids is not null then
    delete from public.membership m where m.id = any (v_ids);
  end if;
end;
$$;
revoke execute on function private.end_support_memberships(uuid) from public;

create function private.support_memberships_on_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- The account that is on the list now, or the one that left the staff.
  perform private.end_support_memberships(case when tg_table_name = 'support_agent' then new.user_id else old.user_id end);
  return null;
end;
$$;
revoke execute on function private.support_memberships_on_change() from public;
create trigger end_support_memberships after insert or update of user_id on private.support_agent
  for each row execute function private.support_memberships_on_change();
create trigger end_support_memberships after delete or update of operator_id, user_id on public.staff_role
  for each row execute function private.support_memberships_on_change();

-- The same once for the accounts on the list now, and what they followed
-- while an operator had let them in. Follows first: ending a membership also
-- ends the follows that need it, with a notice to the rider.
delete from public.subscription s
 using private.support_agent sa
 where sa.user_id = s.device_id
   and not exists (select 1 from public.staff_role sr where sr.operator_id = s.operator_id and sr.user_id = s.device_id)
   and exists (select 1 from public.support_access a
                where a.operator_id = s.operator_id
                  and s.created_at between a.granted_at and coalesce(a.ended_at, a.valid_until));
select private.end_support_memberships(sa.user_id) from private.support_agent sa;
