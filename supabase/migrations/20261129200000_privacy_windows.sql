-- Privacy windows for vehicle positions (buspilot-org/server#17, decided
-- 2026-11-29).
--
-- A vehicle's position is stored only inside a trip window (engine/README.md,
-- "Privacy windows"): while it runs a trip, and after a trip it ran until the
-- trip's window closes (end + grace). Before departure the engine only says
-- that the bus is at the trip's first stop; outside every window it stores
-- no coordinates at all, only when the vehicle was last seen. This matters
-- most when a driver tracks with their own phone and forgets to stop.
--
-- vehicle_state.phase says which of these the row is in:
--   off_duty       no window of the vehicle is open: no location, no
--                  motion; recorded_at is the last time the vehicle was seen;
--   before_start   a trip of the vehicle may start (window open), the bus is
--                  not at its first stop: no location; trip_instance_id is
--                  that trip when it is the vehicle's own;
--   at_start_stop  the bus is at the first stop of the trip in
--                  trip_instance_id, before departure: at_stop_id names the
--                  stop, no location;
--   on_trip        running the trip in trip_instance_id: location as before;
--   after_trip     the trip in trip_instance_id ended, its window is still
--                  open: location as before.
-- last_trip_ended_at: when the vehicle's last trip (that the engine saw)
-- ended, for "off duty · last trip ended HH:MM".
--
-- The checks make the database refuse coordinates outside on_trip and
-- after_trip, whatever writes the row.

alter table public.vehicle_state
  add column phase text,
  add column at_stop_id uuid,
  add column last_trip_ended_at timestamptz;

-- Rows written before this migration: a row linked to a trip that is still
-- active is on that trip; every other row (also one linked to a trip that
-- ended, and rows of vehicles the engine no longer loads) loses its trip
-- link and coordinates now.
update public.vehicle_state vs
   set phase = case
         when exists (select 1 from public.trip_instance ti where ti.id = vs.trip_instance_id and ti.status = 'active') then 'on_trip'
         else 'off_duty'
       end;
update public.vehicle_state
   set trip_instance_id = null, location = null, speed_kmh = null, heading = null, accuracy_m = null
 where phase = 'off_duty';

alter table public.vehicle_state
  alter column phase set not null,
  add constraint vehicle_state_phase_check
    check (phase in ('off_duty', 'before_start', 'at_start_stop', 'on_trip', 'after_trip')),
  add constraint vehicle_state_location_in_window_check
    check (phase in ('on_trip', 'after_trip')
           or (location is null and speed_kmh is null and heading is null and accuracy_m is null)),
  add constraint vehicle_state_at_stop_check
    check (at_stop_id is null or phase = 'at_start_stop'),
  add constraint vehicle_state_off_duty_trip_check
    check (phase <> 'off_duty' or trip_instance_id is null),
  add constraint vehicle_state_at_stop_fkey
    foreign key (operator_id, at_stop_id) references public.stop (operator_id, id) on delete set null (at_stop_id);

comment on column public.vehicle_state.phase is
  'off_duty | before_start | at_start_stop | on_trip | after_trip: location only on_trip and after_trip (privacy windows, engine/README.md)';
comment on column public.vehicle_state.at_stop_id is
  'at_start_stop: the first stop of trip_instance_id, where the bus waits before departure';
comment on column public.vehicle_state.last_trip_ended_at is
  'When the vehicle''s last trip ended (as far as the engine saw), for "off duty · last trip ended HH:MM"';
