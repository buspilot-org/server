-- A replacement bus takes over the trips of a planned shift (server#430).
--
-- The engine looks for a trip on trip_instance.vehicle_id, else on the
-- timetable's usual bus (trip.vehicle_id). A planned shift that got another
-- bus for the day left its trips on the old one: the spare bus was not
-- matched to them, and riders got no tracking and no alerts.
--
-- Now the trips follow the plan: when planned_shift.vehicle_id changes, the
-- shift's trips that were on the old bus and have not started move to the
-- new one, for that day only. A shift that had no bus yet takes along the
-- timetable trips still on their usual bus. Trips on some other bus and
-- running trips stay as they are; trips without any bus still run on
-- whichever bus comes. planned_shift_trip.plan_vehicle_id remembers the bus
-- the plan gave a trip, so a timetable trip taken out of the plan gets its
-- usual bus back, unless a person has given it yet another one meanwhile.

alter table public.planned_shift_trip add column plan_vehicle_id uuid;

comment on column public.planned_shift_trip.plan_vehicle_id is
  'The bus the plan gave this timetable trip instead of its usual one; taken back when the trip leaves the plan while it still has that bus. Only a memory, so no foreign key. Set by the server only.';

-- The apps name the trips; which bus the plan sets is not theirs to say. A
-- trip moves to another shift by deleting and adding it, so its bus follows.
revoke insert, update on public.planned_shift_trip from authenticated;
grant insert (operator_id, planned_shift_id, trip_instance_id) on public.planned_shift_trip to authenticated;

create function private.planned_shift_vehicle_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- In the order of their IDs, so two writers never wait for each other crosswise.
  perform 1
     from public.trip_instance ti
    where ti.id in (select pst.trip_instance_id from public.planned_shift_trip pst where pst.planned_shift_id = new.id)
      and ti.status = 'planned'
    order by ti.id
      for update;

  if new.vehicle_id is null then
    -- No bus any more: timetable trips go back to their usual one.
    update public.trip_instance ti
       set vehicle_id = null
      from public.planned_shift_trip pst
     where pst.planned_shift_id = new.id
       and ti.id = pst.trip_instance_id and ti.status = 'planned'
       and ti.vehicle_id = pst.plan_vehicle_id;
    update public.planned_shift_trip set plan_vehicle_id = null where planned_shift_id = new.id and plan_vehicle_id is not null;
    return null;
  end if;

  with moved as (
    update public.trip_instance ti
       -- Back on the usual bus: nothing special about this day any more.
       set vehicle_id = case when usual.vehicle_id = new.vehicle_id then null else new.vehicle_id end
      from public.planned_shift_trip pst
      join public.trip_instance x on x.id = pst.trip_instance_id
      left join public.trip usual on usual.id = x.trip_id
     where pst.planned_shift_id = new.id
       and ti.id = x.id
       and ti.status = 'planned'
       and case when old.vehicle_id is null then ti.vehicle_id is null and usual.vehicle_id is not null
                else coalesce(ti.vehicle_id, usual.vehicle_id) = old.vehicle_id end
    returning ti.id, ti.kind, ti.vehicle_id
  )
  update public.planned_shift_trip pst
     set plan_vehicle_id = case when m.kind = 'scheduled' then m.vehicle_id end
    from moved m
   where pst.planned_shift_id = new.id and pst.trip_instance_id = m.id;
  return null;
end;
$$;

revoke execute on function private.planned_shift_vehicle_changed() from public;

create trigger planned_shift_vehicle_changed
  after update of vehicle_id on public.planned_shift
  for each row
  when (old.vehicle_id is distinct from new.vehicle_id)
  execute function private.planned_shift_vehicle_changed();

create function private.planned_shift_trip_removed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.trip_instance ti
     set vehicle_id = null
   where ti.id = old.trip_instance_id and ti.kind = 'scheduled' and ti.status = 'planned'
     and ti.vehicle_id = old.plan_vehicle_id;
  return null;
end;
$$;

revoke execute on function private.planned_shift_trip_removed() from public;

create trigger planned_shift_trip_removed
  after delete on public.planned_shift_trip
  for each row
  when (old.plan_vehicle_id is not null)
  execute function private.planned_shift_trip_removed();
