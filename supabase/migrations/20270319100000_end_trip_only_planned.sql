-- Cancel a trip only while it has not started (server#512, for office#225).
--
-- end_trip_early ends a running trip. When Office asks "cancel this trip?" and
-- the bus leaves meanwhile, that would be wrong. With p_only_planned a trip
-- that has started is left as it is, and the answer says so:
--   {"status": "already_started", "trip_status": "active"}
-- Everything else, also who may call it, is as in
-- 20270119100000_end_trip_early.sql. Without the parameter nothing changes.
--
-- Dropped first: a second function with one more optional parameter would make
-- calls without it ambiguous.

drop function public.end_trip_early(uuid, public.trip_end_reason);

create function public.end_trip_early(
  p_trip_instance_id uuid,
  p_reason public.trip_end_reason default null,
  p_only_planned boolean default false
)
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
  -- Locked: a start or another cancel at the same moment comes before or
  -- after this one, and the status read here is the newest.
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
  elsif p_only_planned is distinct from false then
    -- Started meanwhile: it keeps running. An explicit null counts as true,
    -- so that an unset value never ends a running trip.
    return jsonb_build_object('status', 'already_started', 'trip_status', v_ti.status);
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

revoke execute on function public.end_trip_early(uuid, public.trip_end_reason, boolean) from public, anon;
grant execute on function public.end_trip_early(uuid, public.trip_end_reason, boolean) to authenticated;

comment on function public.end_trip_early(uuid, public.trip_end_reason, boolean) is
  'Ends a trip early (server#237): crew of the vehicle''s open shift, owners, editors. Returns status cancelled (not started: won''t run) | ended (ends here) | completed (at the final stop) | already_ended. With p_only_planned (server#512) a trip that has started is left as it is: already_started.';
