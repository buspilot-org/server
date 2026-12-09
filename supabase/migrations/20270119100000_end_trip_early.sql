-- The crew ends a trip early (server#237): the bus won't start, a breakdown,
-- an accident, a road closed.
--
-- One function, public.end_trip_early(trip_instance_id, reason). What it does
-- depends on the trip's state:
--   - planned (not started): cancelled, "this trip won't run";
--   - active, final stop not reached: cancelled, "this trip ends here";
--   - active, at the final stop: completed (as if the drive ended there);
--   - completed or cancelled: nothing, status already_ended.
--
-- "Not served" needs no new state: a cancelled trip's stops that are not in a
-- final state (arrived, departed, passed) were not served. The engine already
-- treats a trip cancelled in the database as over, and sends the `cancelled`
-- alert to riders following the stops it has not served yet.
--
-- Who: the crew (driver or assistant, not left) of the open shift of the
-- trip's vehicle, for a running trip or one not started of today's (or, past
-- midnight, yesterday's) service day in the operator's time zone; owners and
-- editors for any trip of the operator. Through this function a trip any
-- vehicle may run (no vehicle set) is not the crew's to cancel: another bus
-- may run it. (Staff can still update trip_instance.status directly under
-- the older "staff update trips" policy; that path is unchanged here.)
--
-- ended_by and end_reason are written only by this function: a trigger
-- refuses other changes to them from the API roles, so they can be trusted.
--
-- A trip without stop events (a live trip with no planned stops) cannot tell
-- that it reached its end: ending it is stored as cancelled.
--
-- The engine hears it at once (LISTEN buspilot_trip_ended) instead of at its
-- next periodic reload, so the bus is free and riders are told within
-- seconds. Office's own cancel notifies the same way.

create type public.trip_end_reason as enum ('breakdown', 'accident', 'road_closed', 'other');

alter table public.trip_instance
  add column ended_by uuid references auth.users (id) on delete set null,
  add column end_reason public.trip_end_reason;

comment on column public.trip_instance.ended_by is
  'Who ended the trip early or cancelled it through end_trip_early (server#237); null otherwise.';
comment on column public.trip_instance.end_reason is
  'Why the crew ended the trip early (server#237); null: not given, or not ended early.';

-- Staff read the new columns through the staff view (riders never see them).
create or replace view public.staff_trip_instance
with (security_barrier = true)
as
select
  ti.id, ti.operator_id, ti.service_date, ti.kind, ti.trip_id, ti.pattern_id,
  ti.route_id, ti.vehicle_id, ti.status, ti.started_by, ti.progress_m,
  ti.progress_at, ti.last_confirmed_stop_sequence, ti.off_route_since,
  ti.title, ti.visible_until, ti.started_at, ti.ended_at, ti.created_at,
  ti.updated_at, ti.not_before, ti.run, ti.ended_by, ti.end_reason
from public.trip_instance ti
where private.trip_instance_access(ti.id) = 3;

create function public.end_trip_early(p_trip_instance_id uuid, p_reason public.trip_end_reason default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_ti public.trip_instance;
  v_vehicle_id uuid;
  v_final_reached boolean;
  v_status text;
  v_today date;
begin
  select * into v_ti from public.trip_instance ti where ti.id = p_trip_instance_id for update;
  if v_ti.id is not null then
    select (now() at time zone o.timezone)::date into v_today from public.operator o where o.id = v_ti.operator_id;
    v_vehicle_id := coalesce(
      v_ti.vehicle_id,
      case when v_ti.kind = 'scheduled' then (select t.vehicle_id from public.trip t where t.id = v_ti.trip_id) end
    );
  end if;
  if v_uid is null or v_ti.id is null
     or not (
       private.can_edit(v_ti.operator_id)
       or (
         v_vehicle_id is not null
         and private.is_staff(v_ti.operator_id)
         -- The running trip, or one of today's (yesterday's past midnight):
         -- not a trip days ahead.
         and (
           v_ti.status = 'active'
           or v_ti.service_date between v_today - 1 and v_today
         )
         and exists (
           select 1
             from public.shift s
             join public.shift_crew c on c.shift_id = s.id
            where s.operator_id = v_ti.operator_id
              and s.vehicle_id = v_vehicle_id
              and s.ended_at is null
              and c.user_id = v_uid
              and c.left_at is null
         )
       )
     ) then
    raise exception 'not allowed to end this trip' using errcode = 'insufficient_privilege';
  end if;

  if v_ti.status in ('completed', 'cancelled') then
    return jsonb_build_object('status', 'already_ended', 'trip_status', v_ti.status);
  end if;

  if v_ti.status = 'planned' then
    v_status := 'cancelled';
  else
    -- Active: at the final stop, the trip is done; else it ends here.
    select se.state in ('arrived', 'departed', 'passed') into v_final_reached
      from public.stop_event se
     where se.trip_instance_id = v_ti.id
     order by se.stop_sequence desc
     limit 1;
    v_status := case when coalesce(v_final_reached, false) then 'completed' else 'ended' end;
  end if;

  perform set_config('buspilot.end_trip_early', 'on', true);
  update public.trip_instance
     set status = case when v_status = 'completed' then 'completed' else 'cancelled' end::public.trip_instance_status,
         ended_at = now(),
         ended_by = v_uid,
         end_reason = case when v_status = 'completed' then null else p_reason end
   where id = v_ti.id;
  perform set_config('buspilot.end_trip_early', '', true);

  perform pg_notify('buspilot_trip_ended', v_ti.id::text);
  return jsonb_build_object('status', v_status);
end;
$$;

revoke execute on function public.end_trip_early(uuid, public.trip_end_reason) from public, anon;
grant execute on function public.end_trip_early(uuid, public.trip_end_reason) to authenticated;

comment on function public.end_trip_early(uuid, public.trip_end_reason) is
  'Ends a trip early (server#237): crew of the vehicle''s open shift, owners, editors. Returns status cancelled (not started: won''t run) | ended (ends here) | completed (at the final stop) | already_ended.';

-- Office cancels by updating the row: tell the engine as well.
create function private.notify_trip_cancelled()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform pg_notify('buspilot_trip_ended', new.id::text);
  return null;
end;
$$;

revoke execute on function private.notify_trip_cancelled() from public, anon, authenticated;

create trigger notify_trip_cancelled
  after update of status on public.trip_instance
  for each row
  when (old.status <> 'cancelled' and new.status = 'cancelled')
  execute function private.notify_trip_cancelled();

-- Only end_trip_early writes ended_by and end_reason (the API roles have
-- table-wide UPDATE under the staff policy): an audit trail that holds.
create function private.trip_instance_end_columns()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (
       (tg_op = 'INSERT' and (new.ended_by is not null or new.end_reason is not null))
       or (tg_op = 'UPDATE' and (new.ended_by is distinct from old.ended_by or new.end_reason is distinct from old.end_reason))
     )
     and current_user in ('authenticated', 'anon')
     and coalesce(current_setting('buspilot.end_trip_early', true), '') <> 'on' then
    raise exception 'ended_by and end_reason are set by end_trip_early only' using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;

revoke execute on function private.trip_instance_end_columns() from public, anon, authenticated;

create trigger trip_instance_end_columns
  before insert or update of ended_by, end_reason on public.trip_instance
  for each row execute function private.trip_instance_end_columns();
