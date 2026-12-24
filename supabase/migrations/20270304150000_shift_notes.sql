-- Notes from the crew to the office, saved with the shift (server#427).
--
-- They may name children, so only real owners and editors and the crew of
-- that shift read them: no support access, no other drivers. They go with
-- the shift, after operator.shift_log_retention_days.

create table public.shift_note (
  -- Made on the phone, so that a note sent again is saved once.
  id uuid primary key,
  operator_id uuid not null,
  shift_id uuid not null,
  user_id uuid references auth.users (id) on delete set null,
  body text not null check (btrim(body) <> '' and char_length(body) <= 1000),
  -- When it was written; without signal it arrives later.
  written_at timestamptz not null,
  created_at timestamptz not null default now(),
  foreign key (operator_id, shift_id) references public.shift (operator_id, id) on delete cascade
);

create index shift_note_shift_id_idx on public.shift_note (operator_id, shift_id, written_at);
create index shift_note_operator_written_idx on public.shift_note (operator_id, written_at desc);
create index shift_note_user_id_idx on public.shift_note (user_id) where user_id is not null;

comment on table public.shift_note is
  'Notes from the crew to the office (server#427). May name children: read by owners, editors and the shift''s crew only. Written through add_shift_note.';

alter table public.shift_note enable row level security;

create policy "office and the shift's crew read notes" on public.shift_note
  for select to authenticated
  using (
    private.staff_has_role(operator_id, '{owner,editor}')
    or (private.is_shift_crew(shift_id) and private.staff_has_role(operator_id, '{driver}'))
  );
create policy "office and authors delete notes" on public.shift_note
  for delete to authenticated
  using (
    private.staff_has_role(operator_id, '{owner,editor}')
    or (user_id = (select auth.uid()) and private.staff_has_role(operator_id, '{driver}'))
  );

revoke all on public.shift_note from anon, authenticated;
grant select, delete on public.shift_note to authenticated;

create trigger shift_note_limit_ins after insert on public.shift_note
  referencing new table as new_rows for each statement
  execute function private.limit_rows_per_parent('shift_id', '200', 'notes per shift', 'notes_per_shift');

create trigger notify_crew_change_insert after insert on public.shift_note
  referencing new table as changed_rows for each statement execute function private.notify_crew_change();
create trigger notify_crew_change_delete after delete on public.shift_note
  referencing old table as changed_rows for each statement execute function private.notify_crew_change();

-- The ids of deleted notes, for as long as a phone may send one again: a
-- deleted note does not come back.
create table private.shift_note_deleted (
  id uuid primary key,
  deleted_at timestamptz not null default now()
);
create index shift_note_deleted_at_idx on private.shift_note_deleted (deleted_at);
revoke all on private.shift_note_deleted from public, anon, authenticated;

create function private.shift_note_was_deleted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from private.shift_note_deleted d where d.deleted_at < now() - interval '30 days';
  insert into private.shift_note_deleted (id) select o.id from changed_rows o on conflict do nothing;
  return null;
end;
$$;
create trigger shift_note_was_deleted after delete on public.shift_note
  referencing old table as changed_rows for each statement execute function private.shift_note_was_deleted();
revoke execute on function private.shift_note_was_deleted() from public, anon, authenticated;

-- For whoever is or was on the shift's crew, until 7 days after its end: a
-- note can wait on a phone without signal.
create function public.add_shift_note(p_id uuid, p_shift_id uuid, p_body text, p_written_at timestamptz default now())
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
     or not private.is_shift_crew(v_shift.id)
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

comment on function public.add_shift_note(uuid, uuid, text, timestamptz) is
  'Crew: a note to the office, saved with the shift (server#427). p_id is made on the phone; sent again it answers already_saved.';

revoke execute on function public.add_shift_note(uuid, uuid, text, timestamptz) from public, anon;
grant execute on function public.add_shift_note(uuid, uuid, text, timestamptz) to authenticated;
