-- Timetable-based arrival alerts for routes without realtime (server#94).
--
-- Imported operators (open GTFS-JP feeds) have no trip instances
-- (server#93). The engine works out from the timetable when a followed trip
-- is due at the stop and sends an alert labelled as from the timetable. Such
-- an alert has no trip instance: it is keyed by trip and service date.
--
-- Live alerts of a trip instance that runs a timetable trip store its trip
-- and service date too, so one pass is alerted once whichever way: when live
-- alerts take over a trip (GTFS-RT, server#47), a pass already alerted from
-- the timetable is not alerted again. trip_instance is unique by
-- (service_date, trip_id), so live alerts are keyed as before.
--
-- Existing rows get their trip and service date from their trip instance.
-- Deleting a trip deletes its alerts, as deleting its trip instances does.

alter table public.alert_delivery
  alter column trip_instance_id drop not null,
  add column trip_id uuid,
  add column service_date date,
  add constraint alert_delivery_trip_or_instance_check
    check (trip_instance_id is not null or (trip_id is not null and service_date is not null)),
  add constraint alert_delivery_trip_fkey
    foreign key (operator_id, trip_id) references public.trip (operator_id, id) on delete cascade;

comment on column public.alert_delivery.trip_instance_id is
  'The trip instance alerted (live alerts); null for an alert from the timetable (server#94).';
comment on column public.alert_delivery.trip_id is
  'The timetable trip (alerts from the timetable; live alerts of a trip instance that runs one). Null for live trips.';
comment on column public.alert_delivery.service_date is
  'Service date of the trip alerted (with trip_id).';

-- Live alerts: trip and service date from the trip instance, always.
create function private.alert_delivery_set_trip()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.trip_instance_id is not null then
    select ti.trip_id, ti.service_date into new.trip_id, new.service_date
      from public.trip_instance ti
     where ti.id = new.trip_instance_id;
  end if;
  return new;
end;
$$;

revoke execute on function private.alert_delivery_set_trip() from public, anon, authenticated;

create trigger alert_delivery_set_trip
  before insert or update of trip_instance_id on public.alert_delivery
  for each row execute function private.alert_delivery_set_trip();

update public.alert_delivery ad
   set trip_id = ti.trip_id, service_date = ti.service_date
  from public.trip_instance ti
 where ti.id = ad.trip_instance_id;

-- One alert per subscription, trip, service date, stop and kind.
create unique index alert_delivery_trip_pass_key
  on public.alert_delivery (subscription_id, trip_id, service_date, stop_sequence, kind)
  where trip_id is not null;
-- Deleting trips (an imported file no longer has them) finds their alerts.
create index alert_delivery_trip_id_idx on public.alert_delivery (operator_id, trip_id) where trip_id is not null;
