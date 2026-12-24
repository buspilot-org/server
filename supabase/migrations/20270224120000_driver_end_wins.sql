-- The driver's own end of a shift wins over the engine's automatic one, also
-- when it is later (decided 2026-12-24, after server#374).
--
-- Without signal the engine may end a shift while the driver is still
-- working. So far only an earlier end sent by the driver replaced the
-- automatic one (20270206100000_offline_shift_end.sql); a later one was
-- ignored unless late positions showed that the bus was still on its trip.
--
-- end_shift as there, with a later p_ended_at of the driver (or of an owner
-- or editor) taken too: up to the start of the next shift of the same phone
-- or person, and not if it is more than 16 hours after the shift's start
-- (as in the engine: a forgotten shift, ended the next morning; then the
-- automatic end stays). Without p_ended_at an ended shift stays as it is.
-- If another driver had the bus by then, both shifts stay and the office gets
-- a note (shift_overlap_note). bus_end_shift calls it.
create or replace function public.end_shift(p_shift_id uuid, p_ended_at timestamptz default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_shift public.shift;
  v_role public.crew_role;
  v_end timestamptz;
  v_next timestamptz;
begin
  select * into v_shift from public.shift s where s.id = p_shift_id for update;
  if v_shift.id is not null then
    select c.role into v_role from public.shift_crew c where c.shift_id = p_shift_id and c.user_id = v_uid;
  end if;
  if v_uid is null or v_shift.id is null
     or not (private.can_edit(v_shift.operator_id) or (v_role is not null and private.is_staff(v_shift.operator_id))) then
    raise exception 'not allowed to end this shift' using errcode = 'insufficient_privilege';
  end if;

  v_end := least(now(), greatest(v_shift.started_at, coalesce(p_ended_at, now())));

  if v_shift.ended_at is not null then
    -- The engine ended it by itself (no signal) before the driver's end
    -- reached us: the driver's time counts, earlier or later. A time more
    -- than 16 hours after the start is a forgotten shift; else a later one
    -- goes at most to where the phone's or the driver's next shift starts.
    if v_end > v_shift.started_at + interval '16 hours' then
      v_end := v_shift.ended_at;
    elsif v_end > v_shift.ended_at then
      select min(n.started_at) into v_next
        from public.shift n
       where n.id <> p_shift_id and n.started_at > v_shift.started_at
         and (n.tracking_device_id = v_shift.tracking_device_id or n.started_by = v_shift.started_by);
      v_end := greatest(v_shift.ended_at, least(v_end, v_next));
    end if;
    if v_shift.ended_how = 'automatic' and p_ended_at is not null and v_end <> v_shift.ended_at
       and (v_role = 'driver' or private.can_edit(v_shift.operator_id)) then
      update public.shift
         set ended_at = v_end, ended_how = 'by_hand', ended_by = v_uid
       where id = p_shift_id;
      -- Later: the driver leaves then; an assistant at the latest when their
      -- own next shift starts.
      update public.shift_crew c
         set left_at = case when v_end < v_shift.ended_at or c.role = 'driver' then greatest(c.joined_at, v_end)
                            else greatest(v_shift.ended_at, least(v_end, (
                              select min(o.joined_at) from public.shift_crew o
                               where o.user_id = c.user_id and o.shift_id <> c.shift_id and o.joined_at > c.joined_at))) end
       where c.shift_id = p_shift_id and c.left_at = v_shift.ended_at;
      -- Another driver had the bus by then: both shifts stay, and the office
      -- gets the same quiet note as for a start without signal.
      if v_end > v_shift.ended_at then
        insert into public.shift_overlap (operator_id, shift_id, other_shift_id)
        select v_shift.operator_id, p_shift_id, n.id
          from public.shift n
         where n.operator_id = v_shift.operator_id and n.vehicle_id = v_shift.vehicle_id and n.id <> p_shift_id
           and n.started_at < v_end and (n.ended_at is null or n.ended_at > v_shift.started_at)
           and n.started_by is distinct from v_shift.started_by
           and not exists (select 1 from public.shift_overlap o where o.shift_id = n.id and o.other_shift_id = p_shift_id)
        on conflict (shift_id, other_shift_id) do nothing;
      end if;
      return jsonb_build_object('status', 'ended', 'shift', private.shift_json(p_shift_id));
    end if;
    return jsonb_build_object('status', 'already_ended', 'shift', private.shift_json(p_shift_id));
  end if;

  if v_role = 'assistant' and not private.can_edit(v_shift.operator_id) then
    update public.shift_crew set left_at = greatest(joined_at, v_end)
     where shift_id = p_shift_id and user_id = v_uid and left_at is null;
    return jsonb_build_object('status', 'left', 'shift', private.shift_json(p_shift_id));
  end if;

  update public.shift
     set ended_at = v_end, ended_how = 'by_hand', ended_by = v_uid
   where id = p_shift_id;
  update public.shift_crew set left_at = greatest(joined_at, v_end) where shift_id = p_shift_id and left_at is null;
  return jsonb_build_object('status', 'ended', 'shift', private.shift_json(p_shift_id));
end;
$$;

comment on function public.end_shift(uuid, timestamptz) is
  'Ends a shift by hand (driver, owners, editors) or leaves it (assistant), at p_ended_at (between start and now) or now. The driver''s p_ended_at replaces an automatic end, earlier or later. Returns status ended | left | already_ended.';
