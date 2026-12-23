-- Which vehicles have a bus phone or another tracker, for Office's vehicle
-- list (server#52, step 1).
--
-- vehicle.traccar_device_id is the credential for the bus's position, but all
-- staff can read it, drivers included. Step 2 takes the column away from the
-- apps; Office reads this function instead. The function comes first, so
-- Office can switch over before the column goes.
--
-- A bus phone's ID is never returned: Office shows it only as the QR code
-- from issue_vehicle_phone_id. Other trackers' IDs are shown to owners and
-- editors, as before.
create function public.vehicle_trackers(p_operator_id uuid)
returns table (vehicle_id uuid, is_bus_phone boolean, tracker_id text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not coalesce(private.can_edit(p_operator_id), false) then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  return query
    select v.id, private.is_vehicle_phone_id(v.traccar_device_id),
           case when not private.is_vehicle_phone_id(v.traccar_device_id) then v.traccar_device_id end
      from public.vehicle v
     where v.operator_id = p_operator_id
       and v.traccar_device_id is not null;
end;
$$;

comment on function public.vehicle_trackers(uuid) is
  'The operator''s vehicles that have a bus phone or another tracker (owners, editors): is_bus_phone, or the other tracker''s ID. Never a bus phone''s ID (server#52).';

revoke execute on function public.vehicle_trackers(uuid) from public, anon;
grant execute on function public.vehicle_trackers(uuid) to authenticated;
