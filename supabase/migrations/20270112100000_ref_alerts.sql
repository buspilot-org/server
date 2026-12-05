-- Timetable alerts of follows by ref (server#174, step 3c).
--
-- Once an imported feed's rows are gone (server#175), the engine alerts its
-- follows by ref from the timetable file: a pass names its trip by ref, not
-- by row. alert_delivery keeps such a pass by trip_ref and service date,
-- once per follow, stop and kind, as it keeps passes by trip_id.

alter table public.alert_delivery
  drop constraint alert_delivery_trip_or_instance_check,
  add constraint alert_delivery_trip_or_instance_check check (
    trip_instance_id is not null or ((trip_id is not null or trip_ref is not null) and service_date is not null)
  );

-- One alert per pass by ref (alert_delivery_trip_pass_key for passes by row).
create unique index alert_delivery_trip_ref_pass_key
  on public.alert_delivery (subscription_id, trip_ref, service_date, stop_sequence, kind)
  where trip_id is null and trip_instance_id is null and trip_ref is not null;

-- As in 20270107100000_imported_refs.sql, plus: a pass by ref (no trip row,
-- no trip instance) keeps the engine's trip_ref, if it is a canonical ref of
-- the follow's feed.
create or replace function private.alert_delivery_trip_ref()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.trip_id is null and new.trip_instance_id is null and new.trip_ref is not null then
    if not exists (select 1 from public.subscription s
                    where s.id = new.subscription_id and private.is_ref_of(new.trip_ref, s.feed_key)) then
      raise exception 'a pass by ref needs a trip ref of the follow''s feed' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  new.trip_ref := private.import_ref('trip', new.trip_id);
  return new;
end;
$$;
