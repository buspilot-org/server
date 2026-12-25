-- Joining a shift by its bus (server#35): an assistant (添乗員) signed in to
-- Crew picks the bus and joins the driver's running shift, without the code
-- on the driver's phone.
--
-- Decided 2026-12-25:
-- * Every staff member of the operator may join (owner, editor, driver), as
--   with the code; there is no role of its own for assistants. Buspilot
--   support and a bus screen's account are not staff here.
-- * The driver sees who has joined (shift_assistants) and may take someone
--   off the shift (remove_shift_assistant). Who was taken off no longer finds
--   the bus in the list and no longer reads the shift; only the code on the
--   driver's phone lets them join again. Who joined by the bus and left again
--   reads it no longer either: the driver does not see them any more.
-- * Notes to the office may name children: who joined by the bus reads only
--   their own, who joined with the driver's code reads the shift's, as before.
-- * So the code is a secret of its own now (private.shift_join_code). It was
--   the shift's ID, which everybody on the shift knows.
-- * An assistant only ever leaves: end_shift by an owner or editor who had
--   joined as an assistant ended the driver's shift.
--
-- The tables stay closed: a driver still reads no shift or crew row of others.

-- -----------------------------------------------------------------------------
-- Taken off the shift; joined with the code
-- -----------------------------------------------------------------------------

alter table public.shift_crew
  add column removed_at timestamptz,
  add column joined_by_code boolean not null default false,
  add column left_early boolean not null default false,
  add constraint shift_crew_removed_check check (removed_at is null or (role = 'assistant' and left_at is not null));

comment on column public.shift_crew.removed_at is
  'The driver took this assistant off the shift (they also have left_at). Joining with the driver''s code clears it.';
comment on column public.shift_crew.joined_by_code is
  'An assistant who joined with the code on the driver''s phone, not by picking the bus: reads the shift''s notes.';

comment on column public.shift_crew.left_early is
  'An assistant left while the shift went on (end_shift), as opposed to staying until its end. Kept apart from left_at: the shift''s end can move later.';

-- Until now everybody joined with the code.
update public.shift_crew set joined_by_code = true where role = 'assistant';

-- The code on the driver's phone, made when it is first shown. Gone when an
-- assistant is taken off (they may have seen it): the next one is new.
create table private.shift_join_code (
  shift_id uuid primary key references public.shift (id) on delete cascade,
  code uuid not null default gen_random_uuid()
);
revoke all on private.shift_join_code from public, anon, authenticated;

-- As in 20261130100000_shifts.sql, but not for who was taken off, and for who
-- joined by the bus only while they ride along, or if they stayed until the
-- shift ended: else they read neither the shift nor its positions, checks and
-- notes any more.
create or replace function private.is_shift_crew(p_shift_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.shift_crew c
     where c.shift_id = p_shift_id
       and c.user_id = (select auth.uid())
       and c.removed_at is null
       and (c.role = 'driver' or c.joined_by_code or not c.left_early)
  )
$$;

-- Who reads all notes of a shift besides the office: its driver, and
-- assistants who joined with the code.
create function private.reads_shift_notes(p_shift_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.shift_crew c
     where c.shift_id = p_shift_id
       and c.user_id = (select auth.uid())
       and c.removed_at is null
       and (c.role = 'driver' or c.joined_by_code)
  )
$$;

revoke execute on function private.reads_shift_notes(uuid) from public, anon;
grant execute on function private.reads_shift_notes(uuid) to authenticated;

alter policy "office and the shift's crew read notes" on public.shift_note
  using (
    private.staff_has_role(operator_id, '{owner,editor}')
    or ((user_id = (select auth.uid()) or private.reads_shift_notes(shift_id)) and private.staff_has_role(operator_id, '{driver}'))
  );

comment on table public.shift_note is
  'Notes from the crew to the office (server#427). May name children: read by owners, editors, their author, the shift''s driver and assistants who joined with the driver''s code. Written through add_shift_note.';

-- As in 20270304150000_shift_notes.sql, for whoever is or was on the shift's
-- crew, but not for who was taken off. Not is_shift_crew: a note can wait on
-- the phone longer than the leave, and writing one opens nothing to read.
create or replace function public.add_shift_note(p_id uuid, p_shift_id uuid, p_body text, p_written_at timestamptz default now())
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_shift public.shift;
  v_note public.shift_note;
begin
  select s.* into v_shift from public.shift s where s.id = p_shift_id;
  if v_uid is null or v_shift.id is null
     or not exists (
       select 1 from public.shift_crew c
        where c.shift_id = v_shift.id and c.user_id = v_uid and c.removed_at is null)
     or not private.staff_has_role(v_shift.operator_id, '{owner,editor,driver}') then
    raise exception 'not on the crew of this shift' using errcode = 'insufficient_privilege';
  end if;
  if p_id is null or btrim(coalesce(p_body, '')) = '' or char_length(p_body) > 1000 then
    raise exception 'a note has 1-1000 characters' using errcode = 'invalid_parameter_value';
  end if;
  if v_shift.ended_at < now() - interval '7 days' then
    raise exception 'the shift ended more than 7 days ago' using errcode = 'invalid_parameter_value';
  end if;
  if exists (select 1 from private.shift_note_deleted d where d.id = p_id) then
    return jsonb_build_object('status', 'already_saved', 'id', p_id);
  end if;
  insert into public.shift_note (id, operator_id, shift_id, user_id, body, written_at)
  values (p_id, v_shift.operator_id, v_shift.id, v_uid, btrim(p_body),
          -- The phone's clock can be wrong: never before the shift, never ahead.
          least(greatest(coalesce(p_written_at, now()), v_shift.started_at), now()))
  on conflict (id) do nothing
  returning * into v_note;
  if v_note.id is null then
    select * into v_note from public.shift_note n where n.id = p_id;
    if v_note.user_id is distinct from v_uid or v_note.shift_id <> v_shift.id then
      raise exception 'this id is taken' using errcode = 'unique_violation';
    end if;
    return jsonb_build_object('status', 'already_saved', 'id', v_note.id);
  end if;
  return jsonb_build_object('status', 'saved', 'id', v_note.id);
end;
$$;

-- -----------------------------------------------------------------------------
-- Joining
-- -----------------------------------------------------------------------------

-- The operator's running shifts to join, one per bus (two when a second one
-- was started without signal): the bus's name and the driver's display name
-- (null if none is set), and the shift ID to join with. Nothing else: no
-- start time, no phone, no trips, no user IDs.
create function public.shifts_to_join(p_operator_id uuid)
returns table (shift_id uuid, vehicle_name text, driver_name text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.staff_has_role(p_operator_id, '{owner,editor,driver}') then
    raise exception 'not staff of this operator' using errcode = 'insufficient_privilege';
  end if;
  return query
    select s.id, s.vehicle_name, private.staff_display_name(d.user_id)
      from public.shift s
      left join lateral (
        select c.user_id from public.shift_crew c
         where c.shift_id = s.id and c.role = 'driver' and c.left_at is null
         order by c.user_id is distinct from s.started_by, c.joined_at, c.user_id
         limit 1
      ) d on true
     where s.operator_id = p_operator_id
       and s.ended_at is null
       and not exists (
         select 1 from public.shift_crew c
          where c.shift_id = s.id and c.user_id = (select auth.uid()) and c.removed_at is not null)
     order by s.vehicle_name, s.started_at, s.id;
end;
$$;

comment on function public.shifts_to_join(uuid) is
  'Crew: the operator''s running shifts an assistant can join (server#35): shift ID, bus name and driver''s display name only. Staff of the operator.';

-- Joins an open shift as an assistant (添乗員), never tracking; the shift's
-- driver stays its driver. p_code: from the driver's phone. Without it, as
-- when the shift was picked from shifts_to_join, the assistant does not read
-- others' notes, and who was taken off the shift cannot join.
-- Returns {"status": "joined", "shift": {…}}. Errors: 42501 not allowed,
-- unknown shift, or taken off; 22023 not the code of this shift (it may be an
-- older one); P0001 the shift has ended.
drop function public.join_shift(uuid);

create function public.join_shift(p_shift_id uuid, p_code uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_shift public.shift;
begin
  -- Serialises with remove_shift_assistant and the end of the shift.
  select * into v_shift from public.shift s where s.id = p_shift_id for update;
  if v_uid is null or v_shift.id is null or not private.is_staff(v_shift.operator_id) then
    raise exception 'not allowed to join this shift' using errcode = 'insufficient_privilege';
  end if;
  if v_shift.ended_at is not null then
    raise exception 'the shift has ended';
  end if;
  if p_code is not null then
    if not exists (select 1 from private.shift_join_code j where j.shift_id = p_shift_id and j.code = p_code) then
      raise exception 'not the code of this shift' using errcode = 'invalid_parameter_value';
    end if;
  elsif exists (
    select 1 from public.shift_crew c
     where c.shift_id = p_shift_id and c.user_id = v_uid and c.removed_at is not null
  ) then
    raise exception 'join this shift with the driver''s code' using errcode = 'insufficient_privilege';
  end if;

  insert into public.shift_crew as c (operator_id, shift_id, user_id, role, tracking, joined_by_code)
  values (v_shift.operator_id, p_shift_id, v_uid, 'assistant', false, p_code is not null)
  on conflict (shift_id, user_id) do update
    set left_at = null, left_early = false, removed_at = null, joined_by_code = c.joined_by_code or (excluded.joined_by_code and c.role = 'assistant');

  return jsonb_build_object('status', 'joined', 'shift', private.shift_json(p_shift_id));
end;
$$;

comment on function public.join_shift(uuid, uuid) is
  'Joins an open shift as an assistant (crew without tracking). p_code: the code on the driver''s phone (shift_join_code); without it, picked from shifts_to_join.';

-- -----------------------------------------------------------------------------
-- The driver's view
-- -----------------------------------------------------------------------------

-- The caller drives this open shift now.
create function private.drives_shift(p_shift_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.shift s
      join public.shift_crew c on c.shift_id = s.id
     where s.id = p_shift_id and s.ended_at is null
       and c.user_id = (select auth.uid()) and c.role = 'driver' and c.left_at is null
       and private.staff_has_role(s.operator_id, '{owner,editor,driver}')
  )
$$;

-- The shift's code, made if there is none. For the two functions below, which
-- have checked the caller.
create function private.make_shift_join_code(p_shift_id uuid)
returns uuid
language sql
volatile
security definer
set search_path = ''
as $$
  insert into private.shift_join_code (shift_id) values (p_shift_id)
  on conflict (shift_id) do update set shift_id = excluded.shift_id
  returning code
$$;

create function public.shift_join_code(p_shift_id uuid)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if not private.drives_shift(p_shift_id) then
    raise exception 'not the driver of this shift' using errcode = 'insufficient_privilege';
  end if;
  return private.make_shift_join_code(p_shift_id);
end;
$$;

comment on function public.shift_join_code(uuid) is
  'Crew: the code an assistant scans on the driver''s phone (join_shift p_code), for the open shift''s driver only (server#35).';

create function public.bus_shift_join_code(p_shift_id uuid)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_screen public.bus_screen := private.my_bus_screen();
begin
  if not exists (
    select 1 from public.shift s
     where s.id = p_shift_id and s.vehicle_id = v_screen.vehicle_id and s.ended_at is null
  ) then
    raise exception 'not an open shift of this bus' using errcode = 'insufficient_privilege';
  end if;
  return private.make_shift_join_code(p_shift_id);
end;
$$;

comment on function public.bus_shift_join_code(uuid) is
  'A bus screen: shift_join_code for the open shift of its bus (server#35).';

create function public.shift_assistants(p_shift_id uuid)
returns table (user_id uuid, name text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.drives_shift(p_shift_id) then
    raise exception 'not the driver of this shift' using errcode = 'insufficient_privilege';
  end if;
  return query
    select c.user_id, private.staff_display_name(c.user_id)
      from public.shift_crew c
     where c.shift_id = p_shift_id and c.role = 'assistant' and c.left_at is null
     order by c.joined_at, c.user_id;
end;
$$;

comment on function public.shift_assistants(uuid) is
  'Crew: who rides along on the caller''s open shift (server#35), for its driver only: user ID and display name.';

-- Takes an assistant off the caller's shift, also one who has just left by
-- themselves. Sent again, or for somebody else, it answers not_on_shift.
create function public.remove_shift_assistant(p_shift_id uuid, p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform 1 from public.shift s where s.id = p_shift_id for update;
  if not private.drives_shift(p_shift_id) then
    raise exception 'not the driver of this shift' using errcode = 'insufficient_privilege';
  end if;
  update public.shift_crew c
     set left_at = coalesce(c.left_at, greatest(c.joined_at, now())), removed_at = now()
   where c.shift_id = p_shift_id and c.user_id = p_user_id and c.role = 'assistant' and c.removed_at is null;
  if not found then
    return jsonb_build_object('status', 'not_on_shift');
  end if;
  -- They may have seen the code.
  delete from private.shift_join_code where shift_id = p_shift_id;
  return jsonb_build_object('status', 'removed');
end;
$$;

comment on function public.remove_shift_assistant(uuid, uuid) is
  'Crew: the driver takes an assistant off their open shift (server#35). Returns status removed | not_on_shift.';

-- -----------------------------------------------------------------------------
-- An assistant leaves, whatever their role
-- -----------------------------------------------------------------------------

-- As in 20270301100000_overlap_pairs_by_stretch.sql, with two changes:
-- * For an assistant who is an owner or editor, too, it ends nothing and moves
--   no end, also after they left: a leave sent again looks the same. A shift
--   they once rode along on is ended by its driver, another owner or editor, a
--   takeover or the engine.
-- * The answer has the shift only for who may still read it, else null.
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
       and v_role is distinct from 'assistant' then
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
      perform private.record_shift_overlaps(p_shift_id);
      return jsonb_build_object('status', 'ended', 'shift', private.shift_json(p_shift_id));
    end if;
    return jsonb_build_object('status', 'already_ended', 'shift',
      case when private.can_edit(v_shift.operator_id) or private.is_shift_crew(p_shift_id) then private.shift_json(p_shift_id) end);
  end if;

  -- Also an owner or editor who rides along: "Leave" in Crew, or a leave
  -- sent again, must never end the driver's shift.
  if v_role = 'assistant' then
    update public.shift_crew set left_at = greatest(joined_at, v_end), left_early = true
     where shift_id = p_shift_id and user_id = v_uid and left_at is null;
    return jsonb_build_object('status', 'left', 'shift',
      case when private.can_edit(v_shift.operator_id) or private.is_shift_crew(p_shift_id) then private.shift_json(p_shift_id) end);
  end if;

  update public.shift
     set ended_at = v_end, ended_how = 'by_hand', ended_by = v_uid
   where id = p_shift_id;
  update public.shift_crew set left_at = greatest(joined_at, v_end) where shift_id = p_shift_id and left_at is null;
  return jsonb_build_object('status', 'ended', 'shift', private.shift_json(p_shift_id));
end;
$$;

revoke execute on function private.drives_shift(uuid), private.make_shift_join_code(uuid) from public, anon, authenticated;
revoke execute on function
  public.shifts_to_join(uuid), public.join_shift(uuid, uuid), public.shift_join_code(uuid), public.bus_shift_join_code(uuid),
  public.shift_assistants(uuid), public.remove_shift_assistant(uuid, uuid)
  from public, anon;
grant execute on function
  public.shifts_to_join(uuid), public.join_shift(uuid, uuid), public.shift_join_code(uuid), public.bus_shift_join_code(uuid),
  public.shift_assistants(uuid), public.remove_shift_assistant(uuid, uuid)
  to authenticated;
