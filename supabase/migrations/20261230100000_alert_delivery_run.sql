-- Alert deliveries per run of a trip instance (server#9).
--
-- A live trip that started too early is put back to `planned` when the
-- vehicle's scheduled trip takes over (engine/README.md, "Live trips";
-- 20261128100000_live_trip_release.sql). When it later starts again and
-- actually runs, its riders must get their alerts for this real run, but
-- alert_delivery was unique per (subscription, trip instance, stop, kind),
-- so the early start had used them up.
--
-- trip_instance.run counts the runs: 0 when the instance is created, one
-- more each time it goes from active back to planned (a released run). The
-- database keeps it, whoever writes the row: staff (who may update trip
-- instances) cannot set it, so they cannot make the engine alert a run again.
--
-- alert_delivery stores the run it alerted (the engine sends the run it
-- evaluated, never the database's current one, so a late claim of a released
-- run cannot use up an alert of the next one), and is unique per
-- (subscription, trip instance, run, stop, kind): still exactly once per run.
-- Timetable alerts (no trip instance) keep run 0 and their own key by trip
-- and service date (20261218100000_timetable_alerts.sql).
--
-- Existing rows: every trip instance and delivery is run 0, as before.
-- RLS: no new policy. alert_delivery's read policies are unchanged; riders
-- get no privilege on trip_instance.run (below).

alter table public.trip_instance
  add column run integer not null default 0 constraint trip_instance_run_check check (run >= 0);

comment on column public.trip_instance.run is
  'Runs of the instance: 0 when created, +1 each time it goes from active back to planned (a live trip released for a scheduled one). Kept by the database (server#9).';

create function private.trip_instance_run()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.run := 0;
  elsif old.status = 'active' and new.status = 'planned' then
    new.run := old.run + 1;
  else
    new.run := old.run;
  end if;
  return new;
end;
$$;

revoke execute on function private.trip_instance_run() from public, anon, authenticated;

-- Riders do not need the run (the engine and staff do): no column privilege
-- for anon and authenticated, as progress_m and vehicle_id. Staff read it
-- through public.staff_trip_instance, which keeps every column (as in
-- 20261220100000_live_trip_not_before.sql, plus run at the end).
create or replace view public.staff_trip_instance
with (security_barrier = true)
as
select
  ti.id, ti.operator_id, ti.service_date, ti.kind, ti.trip_id, ti.pattern_id,
  ti.route_id, ti.vehicle_id, ti.status, ti.started_by, ti.progress_m,
  ti.progress_at, ti.last_confirmed_stop_sequence, ti.off_route_since,
  ti.title, ti.visible_until, ti.started_at, ti.ended_at, ti.created_at,
  ti.updated_at, ti.not_before, ti.run
from public.trip_instance ti
where private.trip_instance_access(ti.id) = 3;

create trigger trip_instance_run
  before insert or update on public.trip_instance
  for each row execute function private.trip_instance_run();

alter table public.alert_delivery
  add column run integer not null default 0 constraint alert_delivery_run_check check (run >= 0);

comment on column public.alert_delivery.run is
  'The run of the trip instance alerted (trip_instance.run when the engine evaluated it); 0 for timetable alerts (server#9).';

alter table public.alert_delivery
  drop constraint alert_delivery_subscription_id_trip_instance_id_stop_sequen_key,
  add constraint alert_delivery_run_key unique (subscription_id, trip_instance_id, run, stop_sequence, kind);
