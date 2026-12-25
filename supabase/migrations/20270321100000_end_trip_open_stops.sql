-- Ending a trip whose last stops are served in any order (server#516).
--
-- end_trip_early asked only for the stop with the highest sequence: once the
-- bus had reached it, a running trip was stored as completed. With stops in
-- any order (20270223100000_live_trip_any_order.sql) that stop can be served
-- while an earlier one is still open. The engine tells riders "the bus won't
-- come" only for trips that ended early (stored as cancelled), so those at
-- the open stop heard nothing and kept waiting.
--
-- Now such a trip is completed only when none of these stops is left to
-- serve. Trips whose stops are in order end as before, and so does the rest of
-- the function (20270319100000_end_trip_only_planned.sql).

-- Nothing is left to serve on this running trip:
--   - stops in order: the bus has reached the last one;
--   - the last stops in any order: it has reached every one of them. An open
--     one within 75 m of the one the bus stands at is served with it.
-- Which stops count is as in the engine (anyOrderStart in core/types.ts,
-- servingOrder in core/itinerary.ts, itineraryArrivedRadiusM): the marked
-- ones at the end of the plan, two or more, never the first stop.
-- A trip without stops is never served: it cannot tell.
create function private.trip_served(p_trip_instance_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with any_order as (
    select tis.stop_sequence, s.location, coalesce(se.state, 'upcoming') as state
      from public.trip_instance_stop tis
      join public.stop s on s.id = tis.stop_id
      left join public.stop_event se
        on se.trip_instance_id = tis.trip_instance_id and se.stop_sequence = tis.stop_sequence
     where tis.trip_instance_id = p_trip_instance_id
       and tis.stop_sequence > (
         select greatest(min(f.stop_sequence), max(f.stop_sequence) filter (where not f.any_order))
           from public.trip_instance_stop f
          where f.trip_instance_id = p_trip_instance_id)
  )
  select case
    when (select count(*) from any_order) >= 2 then not exists (
      select 1
        from any_order o
       where o.state in ('upcoming', 'approaching')
         and not exists (
           select 1 from any_order h
            where h.state = 'arrived' and extensions.st_dwithin(h.location, o.location, 75))
    )
    else coalesce((
      select se.state in ('arrived', 'departed', 'passed')
        from public.stop_event se
       where se.trip_instance_id = p_trip_instance_id
       order by se.stop_sequence desc
       limit 1), false)
  end;
$$;

revoke execute on function private.trip_served(uuid) from public, anon, authenticated;

comment on function private.trip_served(uuid) is
  'No stop is left to serve on a running trip (server#516): the last one is reached, or every one of the last stops in any order. For end_trip_early.';

create or replace function public.end_trip_early(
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
    -- Active: with no stop left to serve, the trip is done; else it ends here.
    v_status := case when private.trip_served(v_ti.id) then 'completed' else 'ended' end;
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

comment on function public.end_trip_early(uuid, public.trip_end_reason, boolean) is
  'Ends a trip early (server#237): crew of the vehicle''s open shift, owners, editors. Returns status cancelled (not started: won''t run) | ended (ends here) | completed (no stop left to serve, server#516) | already_ended. With p_only_planned (server#512) a trip that has started is left as it is: already_started.';
