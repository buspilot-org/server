-- The office's note about two drivers on one bus, after "Change bus"
-- (server#416).
--
-- shift_overlap_note (20270224110000_start_shift_offline.sql) compared whole
-- shifts and named the bus the shift is on now. After a change of bus that
-- was the wrong bus or a too long time, and two drivers who were never on one
-- bus together got a note. Now it compares the stretches each shift spent on
-- each bus. Same columns and access; which pairs are kept in shift_overlap
-- and resolve_shift_overlap do not change.

-- The buses a shift was on, in order: the bus at the start, then each change
-- (shift_vehicle_change). left_at is null while the shift is on the bus;
-- ended_how is set on the stretch the shift ended in. The end counts also
-- when it is dated before a change (an end sent later): the stretches after
-- it have no length or a negative one.
-- Security invoker: it reads what the caller may read.
create function private.shift_stretches(p_shift_id uuid)
returns table (vehicle_id uuid, vehicle_name text, from_at timestamptz, left_at timestamptz, ended_how public.shift_ended_how)
language sql
stable
set search_path = ''
as $$
  select b.vehicle_id, b.vehicle_name, b.from_at,
         least(b.next_at, s.ended_at),
         case when b.next_at is null or s.ended_at <= b.next_at then s.ended_how end
    from public.shift s
    cross join lateral (
      select u.vehicle_id, u.vehicle_name, u.from_at, lead(u.from_at) over (order by u.n) as next_at
        from (
          select 0::bigint as n, s.started_at as from_at,
                 case when c.id is null then s.vehicle_id else c.from_vehicle_id end as vehicle_id,
                 coalesce(c.from_vehicle_name, s.vehicle_name) as vehicle_name
            from (select 1) one
            left join lateral (
              select f.id, f.from_vehicle_id, f.from_vehicle_name
                from public.shift_vehicle_change f
               where f.shift_id = s.id
               order by f.changed_at, f.id
               limit 1) c on true
          union all
          select row_number() over (order by c.changed_at, c.id), c.changed_at, c.to_vehicle_id, c.to_vehicle_name
            from public.shift_vehicle_change c
           where c.shift_id = s.id
        ) u
    ) b
   where s.id = p_shift_id
$$;

comment on function private.shift_stretches(uuid) is
  'The buses a shift was on, in order, from when to when (left_at null: still on it). For shift_overlap_note.';

revoke execute on function private.shift_stretches(uuid) from public, anon;
grant execute on function private.shift_stretches(uuid) to authenticated, service_role;

-- The notes for the office: pairs nobody has sorted out yet that were on one
-- bus together for more than five minutes at a time. Of several such times,
-- the one still going on, else the longest. The times are read now, so a note
-- goes by itself when the driver's own end arrives and nothing is left. If
-- the shift that was on the bus first ended there by itself, it is no news
-- either: its driver had stopped and only the end was missing.
create or replace view public.shift_overlap_note with (security_invoker = true) as
  select o.id, o.operator_id, o.created_at,
         t.vehicle_id, t.vehicle_name,
         s.id as shift_id, s.started_by as driver_user_id, s.started_at, s.ended_at,
         x.id as other_shift_id, x.started_by as other_driver_user_id, x.started_at as other_started_at, x.ended_at as other_ended_at,
         t.overlap_from, t.overlap_to
    from public.shift_overlap o
    join public.shift s on s.id = o.shift_id
    join public.shift x on x.id = o.other_shift_id
    cross join lateral (
      select a.vehicle_id, a.vehicle_name,
             greatest(a.from_at, b.from_at) as overlap_from,
             least(a.left_at, b.left_at) as overlap_to
        from private.shift_stretches(s.id) a
        join private.shift_stretches(x.id) b
          -- A deleted vehicle leaves only its name (as it was then: a bus
          -- renamed between the two and deleted later no longer matches).
          on a.vehicle_id = b.vehicle_id or (a.vehicle_id is null and b.vehicle_id is null and a.vehicle_name = b.vehicle_name)
       where coalesce(least(a.left_at, b.left_at), now()) - greatest(a.from_at, b.from_at) > interval '5 minutes'
         and case when a.from_at <= b.from_at then a.ended_how else b.ended_how end is distinct from 'automatic'
       order by least(a.left_at, b.left_at) is null desc,
                least(a.left_at, b.left_at) - greatest(a.from_at, b.from_at) desc,
                greatest(a.from_at, b.from_at) desc
       limit 1
    ) t
   where o.resolved_at is null;

comment on view public.shift_overlap_note is
  'For Office: two drivers had the same bus at the same time (a start or an end reached the server late). vehicle_id, vehicle_name, overlap_from and overlap_to are the bus and the time they were on it together, also after a change of bus; overlap_to is null while both are still on it. resolve_shift_overlap(id) puts a note away.';
