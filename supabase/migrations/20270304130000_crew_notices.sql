-- Notices from the office to the crew, with a push (server#425).
--
-- The office writes a notice to all crew or to one person; Buspilot Crew lists
-- it, and a push says that one came. The push never carries the text: it can
-- show on a locked phone, and the text may hold a name.
--
-- A push token belongs to a sign-in, not to a phone: one row per Auth session.
-- The app deletes it at sign-out. A row whose session is gone (signed out
-- elsewhere, staff card cancelled or over) is never sent to
-- (private.crew_push_valid) and the daily purge deletes it. No foreign key to
-- auth.sessions, for the order of locks of 20270226100000_staff_cards.sql.
--
-- Nothing is pushed to someone on an open shift. The app shows the notice once
-- the bus stands; if it is still unread after the shift, the push goes then.
--
-- The engine hears of a new notice on LISTEN buspilot_crew and claims the
-- pushes; the database makes no outbound calls.

create table public.crew_notice (
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null references public.operator (id) on delete cascade,
  -- null: everyone who works at the operator.
  user_id uuid,
  body text not null check (btrim(body) <> '' and char_length(body) <= 1000),
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  withdrawn_at timestamptz,
  unique (operator_id, id),
  -- A notice to one person goes when they leave.
  foreign key (operator_id, user_id) references public.staff_role (operator_id, user_id) on delete cascade
);

create index crew_notice_operator_created_idx on public.crew_notice (operator_id, created_at desc);
create index crew_notice_user_id_idx on public.crew_notice (operator_id, user_id) where user_id is not null;
create index crew_notice_created_by_idx on public.crew_notice (created_by) where created_by is not null;
create index crew_notice_created_at_idx on public.crew_notice (created_at) where withdrawn_at is null;

comment on table public.crew_notice is
  'Notices from the office to all crew (user_id null) or one person (server#425). Kept as long as the shift log.';

create table public.crew_notice_read (
  operator_id uuid not null,
  notice_id uuid not null,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  read_at timestamptz not null default now(),
  primary key (notice_id, user_id),
  foreign key (operator_id, notice_id) references public.crew_notice (operator_id, id) on delete cascade
);

create index crew_notice_read_user_id_idx on public.crew_notice_read (user_id);

comment on table public.crew_notice_read is 'Who has read which notice from the office (server#425).';

alter table public.crew_notice enable row level security;
alter table public.crew_notice_read enable row level security;

-- Real owners and editors only: a notice speaks for the operator and can be
-- about a person, so support access does not reach it.
create policy "office reads crew notices" on public.crew_notice
  for select to authenticated
  using (private.staff_has_role(operator_id, '{owner,editor}'));
create policy "crew read their notices" on public.crew_notice
  for select to authenticated
  using (
    withdrawn_at is null
    and (user_id is null or user_id = (select auth.uid()))
    and private.staff_has_role(operator_id, '{owner,editor,driver}')
  );
create policy "office writes crew notices" on public.crew_notice
  for insert to authenticated
  with check (created_by = (select auth.uid()) and private.staff_has_role(operator_id, '{owner,editor}'));
create policy "office withdraws crew notices" on public.crew_notice
  for update to authenticated
  using (private.staff_has_role(operator_id, '{owner,editor}'))
  with check (private.staff_has_role(operator_id, '{owner,editor}'));

create policy "office and reader see reads" on public.crew_notice_read
  for select to authenticated
  using (user_id = (select auth.uid()) or private.staff_has_role(operator_id, '{owner,editor}'));
-- The notice is looked up under the reader's own rights.
create policy "crew mark notices read" on public.crew_notice_read
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.crew_notice n where n.id = notice_id and n.operator_id = crew_notice_read.operator_id)
  );

revoke all on public.crew_notice, public.crew_notice_read from anon, authenticated;
grant select on public.crew_notice, public.crew_notice_read to authenticated;
grant insert (operator_id, user_id, body) on public.crew_notice to authenticated;
grant update (withdrawn_at) on public.crew_notice to authenticated;
grant insert (operator_id, notice_id) on public.crew_notice_read to authenticated;

-- The time is the database's, and a withdrawn notice stays withdrawn.
create function private.crew_notice_withdraw()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.withdrawn_at := coalesce(old.withdrawn_at, case when new.withdrawn_at is not null then now() end);
  return new;
end;
$$;

create trigger crew_notice_withdraw
  before update of withdrawn_at on public.crew_notice
  for each row execute function private.crew_notice_withdraw();

insert into private.operator_row_limit (table_name, max_rows, per_day, what, key) values
  ('crew_notice', 200, true, 'crew notices per day', 'crew_notices_per_day');
create trigger crew_notice_operator_day_limit_ins after insert on public.crew_notice
  referencing new table as new_rows for each statement
  execute function private.limit_rows_per_operator_day();

-- -----------------------------------------------------------------------------
-- Telling the engine: '<table>:<operator id>', once per statement and operator
-- -----------------------------------------------------------------------------

create function private.notify_crew_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_notify('buspilot_crew', tg_table_name || ':' || r.operator_id::text)
     from (select distinct c.operator_id from changed_rows c) r;
  return null;
end;
$$;

create trigger notify_crew_change_insert after insert on public.crew_notice
  referencing new table as changed_rows for each statement execute function private.notify_crew_change();
create trigger notify_crew_change_update after update on public.crew_notice
  referencing new table as changed_rows for each statement execute function private.notify_crew_change();
create trigger notify_crew_change_insert after insert on public.crew_notice_read
  referencing new table as changed_rows for each statement execute function private.notify_crew_change();

-- -----------------------------------------------------------------------------
-- Push tokens
-- -----------------------------------------------------------------------------

create table private.crew_push_token (
  session_id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  -- The operator the app is set up for: only its notices are pushed here.
  operator_id uuid not null references public.operator (id) on delete cascade,
  token text not null unique check (char_length(token) between 1 and 1024),
  language text check (language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{1,8})*$'),
  updated_at timestamptz not null default now()
);

create index crew_push_token_operator_user_idx on private.crew_push_token (operator_id, user_id);
create index crew_push_token_user_id_idx on private.crew_push_token (user_id);

comment on table private.crew_push_token is
  'Push target of a crew member''s sign-in in Buspilot Crew (server#425): one per Auth session, never for a phone. Send only where private.crew_push_valid.';

create table private.crew_notice_push (
  notice_id uuid not null references public.crew_notice (id) on delete cascade,
  session_id uuid not null,
  -- pending (being sent), retry (again after not_before), sent, invalid_token, failed: <code>
  result text not null default 'pending',
  not_before timestamptz,
  attempts integer not null default 1,
  at timestamptz not null default now(),
  primary key (notice_id, session_id)
);

comment on table private.crew_notice_push is
  'One row per notice and sign-in the engine claimed for a push (server#425), so each is sent once.';

revoke all on private.crew_push_token, private.crew_notice_push from public, anon, authenticated;

create function private.jwt_session_id()
returns uuid
language sql
stable
set search_path = ''
as $$
  select case when s ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then s::uuid end
    from (select auth.jwt() ->> 'session_id' as s) x
$$;

-- The sign-in is still there, and the person still works at the operator.
create function private.crew_push_valid(p_session_id uuid, p_user_id uuid, p_operator_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from auth.sessions s
                  where s.id = p_session_id and s.user_id = p_user_id
                    and (s.not_after is null or s.not_after > now()))
     and not exists (select 1 from private.card_session cs
                      where cs.session_id = p_session_id and (cs.ended_at is not null or cs.expires_at <= now()))
     and exists (select 1 from public.staff_role sr where sr.operator_id = p_operator_id and sr.user_id = p_user_id)
$$;

create function public.register_crew_push(p_operator_id uuid, p_token text, p_language text default null)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_session uuid := private.jwt_session_id();
begin
  if v_uid is null or v_session is null or private.is_bus_account(v_uid)
     or not private.crew_push_valid(v_session, v_uid, p_operator_id) then
    raise exception 'operator not found or not allowed' using errcode = 'insufficient_privilege';
  end if;
  if coalesce(p_token, '') = '' or char_length(p_token) > 1024 then
    raise exception 'token must be 1-1024 characters' using errcode = 'invalid_parameter_value';
  end if;
  -- A new target: what the old one could not take is due again.
  delete from private.crew_notice_push p
   where p.session_id = v_session and p.result = 'invalid_token'
     and not exists (select 1 from private.crew_push_token t where t.session_id = v_session and t.token = p_token);
  -- The phone's token was another sign-in's: whoever is signed in now has it.
  delete from private.crew_push_token t where t.token = p_token and t.session_id <> v_session;
  insert into private.crew_push_token as t (session_id, user_id, operator_id, token, language)
  values (v_session, v_uid, p_operator_id, p_token,
          case when p_language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{1,8})*$' then p_language end)
  on conflict (session_id) do update
     set operator_id = excluded.operator_id, token = excluded.token, language = excluded.language, updated_at = now();
end;
$$;

comment on function public.register_crew_push(uuid, text, text) is
  'Buspilot Crew: this sign-in gets the operator''s crew pushes on this phone (server#425). Takes the token away from any other sign-in.';

create function public.remove_crew_push()
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  delete from private.crew_push_token t
   where t.session_id = private.jwt_session_id() and t.user_id = (select auth.uid())
$$;

comment on function public.remove_crew_push() is
  'Buspilot Crew, right before sign-out: no more pushes for this sign-in (server#425).';

revoke execute on function public.register_crew_push(uuid, text, text), public.remove_crew_push() from public, anon;
grant execute on function public.register_crew_push(uuid, text, text), public.remove_crew_push() to authenticated;

-- -----------------------------------------------------------------------------
-- The engine: claim and finish
-- -----------------------------------------------------------------------------

-- Claims the pushes to send now, each once also with several engines: notices
-- of the last p_max_age, not withdrawn, unread, for sign-ins that are valid
-- and whose person is on no open shift.
create function private.claim_crew_notice_pushes(p_limit integer default 200, p_max_age interval default interval '1 day')
returns table (notice_id uuid, session_id uuid, operator_id uuid, token text, language text, attempts integer)
language sql
volatile
security definer
set search_path = ''
as $$
  with due as (
    select n.id as notice_id, t.session_id
      from public.crew_notice n
      join private.crew_push_token t
        on t.operator_id = n.operator_id and (n.user_id is null or n.user_id = t.user_id)
      left join private.crew_notice_push p on p.notice_id = n.id and p.session_id = t.session_id
     where n.withdrawn_at is null
       and n.created_at > now() - p_max_age
       -- Whoever wrote it knows it.
       and t.user_id is distinct from n.created_by
       and (p.notice_id is null or (p.result = 'retry' and p.not_before <= now()))
       and not exists (select 1 from public.crew_notice_read r where r.notice_id = n.id and r.user_id = t.user_id)
       and not exists (
         select 1 from public.shift_crew c join public.shift s on s.id = c.shift_id
          where c.user_id = t.user_id and c.left_at is null and s.ended_at is null)
       and private.crew_push_valid(t.session_id, t.user_id, t.operator_id)
     order by n.created_at, n.id, t.session_id
     limit p_limit
  ), claimed as (
    insert into private.crew_notice_push as p (notice_id, session_id)
    select d.notice_id, d.session_id from due d
    on conflict on constraint crew_notice_push_pkey do update
       set result = 'pending', not_before = null, attempts = p.attempts + 1, at = now()
     where p.result = 'retry' and p.not_before <= now()
    returning p.notice_id, p.session_id, p.attempts
  )
  select c.notice_id, c.session_id, t.operator_id, t.token, t.language, c.attempts
    from claimed c join private.crew_push_token t on t.session_id = c.session_id
$$;

create function private.finish_crew_notice_push(p_notice_id uuid, p_session_id uuid, p_result text, p_retry_in interval default null)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  update private.crew_notice_push p
     set result = p_result, not_before = case when p_result = 'retry' then now() + p_retry_in end, at = now()
   where p.notice_id = p_notice_id and p.session_id = p_session_id and p.result = 'pending'
$$;

-- FCM no longer knows the target; not if the phone registered a new one meanwhile.
create function private.clear_crew_push_token(p_session_id uuid, p_token text)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  delete from private.crew_push_token t where t.session_id = p_session_id and t.token = p_token
$$;

-- -----------------------------------------------------------------------------
-- Retention: with the daily purge
-- -----------------------------------------------------------------------------

create function private.purge_crew_messages()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.crew_notice n
   using public.operator o
   where o.id = n.operator_id and n.created_at < now() - make_interval(days => o.shift_log_retention_days);
  delete from private.crew_notice_push p where p.at < now() - interval '30 days';
  delete from private.crew_push_token t where not private.crew_push_valid(t.session_id, t.user_id, t.operator_id);
end;
$$;

revoke execute on function
  private.crew_notice_withdraw(),
  private.notify_crew_change(),
  private.jwt_session_id(),
  private.crew_push_valid(uuid, uuid, uuid),
  private.claim_crew_notice_pushes(integer, interval),
  private.finish_crew_notice_push(uuid, uuid, text, interval),
  private.clear_crew_push_token(uuid, text),
  private.purge_crew_messages()
from public, anon, authenticated;
grant execute on function
  private.claim_crew_notice_pushes(integer, interval),
  private.finish_crew_notice_push(uuid, uuid, text, interval),
  private.clear_crew_push_token(uuid, text),
  private.purge_crew_messages()
to service_role;

-- The daily purge (latest in 20261225100000_auth_audit_purge.sql), with the crew
-- messages added.
create or replace function private.purge_expired_data()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Before the followed-stop log purge: stops released now are freed in 30
  -- days, not today.
  perform private.purge_finished_live_trip_subscriptions();
  perform private.purge_past_once_follows();
  perform private.purge_shift_log();
  perform private.purge_post_deliveries();
  perform private.purge_crew_messages();

  delete from public.alert_delivery where created_at < now() - interval '30 days';
  delete from public.follow_notice where created_at < now() - interval '30 days';
  delete from public.vehicle_event where received_at < now() - interval '30 days';
  delete from public.boarding_event where occurred_at < now() - interval '30 days';
  delete from private.invite_redemption_failure where attempted_at < now() - interval '1 day';
  -- Supabase Auth's audit log (sign-ups, token refreshes, …, with the user's
  -- ID): Supabase never cleans it up, so it would outlive deleted devices
  -- (server#145).
  delete from auth.audit_log_entries where created_at < now() - interval '30 days';
  -- Followed-stop log: freed 30 days after the device stopped following.
  delete from private.followed_stop_log where released_at < now() - interval '30 days';

  -- Inactive rider devices: delete the anonymous auth user; device,
  -- memberships, subscriptions and alert log follow by cascade.
  delete from auth.users u
   using public.device d
   where d.id = u.id
     and u.is_anonymous
     and d.last_seen_at < now() - interval '90 days';
  delete from public.device d where d.last_seen_at < now() - interval '90 days';

  -- Anonymous users that never registered a device (public routes only):
  -- delete 90 days after their last session activity (token refresh) or
  -- sign-in. Their sessions go with them.
  delete from auth.users u
   where u.is_anonymous
     and not exists (select 1 from public.device d where d.id = u.id)
     and greatest(
           u.created_at,
           u.last_sign_in_at,
           (select max(greatest(s.updated_at, s.refreshed_at at time zone 'UTC'))
              from auth.sessions s where s.user_id = u.id)
         ) < now() - interval '90 days';
end;
$$;
