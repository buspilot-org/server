-- Emails to an operator's owners when Buspilot support access starts, is
-- renewed and ends (server#198, follow-up to 20270108100000_support_access.sql).
--
-- The database queues the mails in private.support_mail (an outbox), one row
-- per owner; the engine sends them over SMTP (engine/src/mail/). The database
-- makes no outbound calls: plain Postgres, no pg_net, no hosted-only feature.
--
-- * started: an owner let support in. extended / changed: a new grant
--   replaced an open one and ends later / earlier; one mail, not "ended" plus
--   "started". ended: ended early. expired: ran out at valid_until.
-- * Triggers on support_access queue the first four, so a grant the
--   team starts or ends with direct SQL is told too (one that only moves
--   valid_until is not). Grants that ran out are queued when the
--   engine looks for mail (queue_expired_support_mails), so nothing piles up
--   where no engine sends mail, and no job runs every minute for it.
-- * Never twice: a row goes from queued to sending before the send and back
--   to queued only when the mail was certainly not taken. A row whose
--   outcome is not known (the engine died, the connection broke during the
--   send) is not sent again: a lost mail is better than a second one, and
--   Office shows the state anyway.
-- * No addresses in the table: the engine gets them when it claims a row,
--   and only for people who are still owners. Only the service role and the
--   engine reach the table.
-- * Not sent any more 3 days after the event, so an installation that sets
--   up mail later doesn't send old news. Rows are deleted after 7 days.
--   Keep 7 days longer than the 3: a row also says "told already" for a
--   grant that ran out.

-- A grant ended because a new one took its place, not by "end now".
alter table public.support_access add column replaced boolean not null default false;
comment on column public.support_access.replaced is
  'Ended because an owner granted access again (grant_support_access), not with end_support_access() (server#198).';

create table private.support_mail (
  id bigint generated always as identity primary key,
  access_id uuid not null references public.support_access (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('started', 'extended', 'changed', 'ended', 'expired')),
  -- When it happened: the order of a person's mails, their age.
  event_at timestamptz not null,
  -- failed: given up; unknown: the server may have taken it, not sent again.
  state text not null default 'queued' check (state in ('queued', 'sending', 'sent', 'failed', 'unknown')),
  attempts integer not null default 0,
  not_before timestamptz,
  claimed_at timestamptz,
  finished_at timestamptz,
  unique (access_id, user_id, kind)
);

create index support_mail_queued_idx on private.support_mail (event_at, id) where state in ('queued', 'sending');
create index support_mail_user_id_idx on private.support_mail (user_id);

comment on table private.support_mail is
  'Outbox of emails to owners about support access (server#198): one row per grant, owner and kind. No addresses. Written by triggers and the engine; rows are deleted after 7 days.';

alter table private.support_mail enable row level security;
revoke all on table private.support_mail from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Queueing
-- -----------------------------------------------------------------------------

-- One row per owner of the operator now.
create function private.queue_support_mail(p_access_id uuid, p_operator_id uuid, p_kind text, p_event_at timestamptz)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  insert into private.support_mail (access_id, user_id, kind, event_at)
  select p_access_id, sr.user_id, p_kind, p_event_at
    from public.staff_role sr
   where sr.operator_id = p_operator_id and sr.role = 'owner'
  on conflict (access_id, user_id, kind) do nothing
$$;

-- Grants that ran out in the last 3 days (of one operator, or all) and
-- nobody was told about. For all operators only a minute later: a renewal
-- that started just before the end may not be committed yet, and then the
-- grant was replaced and did not run out. A new grant asks for its own
-- operator, holding the lock of grant_support_access.
create function private.queue_expired_support_mails(p_operator_id uuid default null)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  select private.queue_support_mail(a.id, a.operator_id, 'expired', a.valid_until)
    from public.support_access a
   where a.valid_until <= now() - case when p_operator_id is null then interval '1 minute' else interval '0' end
     and a.valid_until > now() - interval '3 days'
     and (a.ended_at is null or a.ended_at >= a.valid_until)
     and (p_operator_id is null or a.operator_id = p_operator_id)
     and not exists (select 1 from private.support_mail m where m.access_id = a.id and m.kind = 'expired')
$$;

create function private.support_access_mail()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old_until timestamptz;
begin
  if tg_op = 'INSERT' then
    -- A grant that ran out just now is told first.
    perform private.queue_expired_support_mails(new.operator_id);
    select max(a.valid_until) into v_old_until
      from public.support_access a
     where a.operator_id = new.operator_id and a.replaced and a.ended_at = new.granted_at and a.id <> new.id;
    perform private.queue_support_mail(
      new.id, new.operator_id,
      case when v_old_until is null then 'started' when new.valid_until >= v_old_until then 'extended' else 'changed' end,
      new.granted_at);
  elsif old.ended_at is null and new.ended_at is not null and new.ended_at < new.valid_until and not new.replaced then
    perform private.queue_support_mail(new.id, new.operator_id, 'ended', new.ended_at);
  end if;
  return null;
end;
$$;

create trigger support_access_mail after insert or update of ended_at on public.support_access
  for each row execute function private.support_access_mail();

-- As in 20270108100000_support_access.sql, with `replaced`.
create or replace function public.grant_support_access(p_operator_id uuid, p_days integer)
returns public.support_access
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.support_access;
begin
  if not private.is_owner(p_operator_id) then
    raise exception 'only owners let support help' using errcode = 'insufficient_privilege';
  end if;
  if p_days is null or p_days not in (7, 30) then
    raise exception 'support access is for 7 or 30 days' using errcode = 'invalid_parameter_value';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('support_access:' || p_operator_id::text, 0));
  update public.support_access a
     set ended_at = now(), ended_by = (select auth.uid()), replaced = true
   where a.operator_id = p_operator_id and a.ended_at is null and a.valid_until > now();
  insert into public.support_access (operator_id, granted_by, valid_until)
  values (p_operator_id, (select auth.uid()), now() + make_interval(days => p_days))
  returning * into v_row;
  return v_row;
end;
$$;

-- -----------------------------------------------------------------------------
-- Sending (the engine)
-- -----------------------------------------------------------------------------

-- Takes the next mail to send now and marks it as being sent; no row when
-- there is none. Safe with several engines. A person's mails about one
-- operator go out in order: a later one waits while an earlier one is still
-- to be sent (or has been in sending for less than 10 minutes). Rows of
-- people who are no longer owners or have no address stay until deleted.
create function private.claim_support_mail()
returns table (
  id bigint, kind text, attempts integer, email text, operator_name jsonb, timezone text,
  -- Who let support in or ended it: their name, else their address; null if
  -- they are no longer staff, or nobody (direct SQL).
  actor text,
  granted_at timestamptz, valid_until timestamptz, ended_at timestamptz
)
language sql
volatile
security definer
set search_path = ''
as $$
  with next as (
    select m.id
      from private.support_mail m
      join public.support_access a on a.id = m.access_id
     where m.state = 'queued'
       and m.event_at > now() - interval '3 days'
       and (m.not_before is null or m.not_before <= now())
       and exists (
         select 1 from public.staff_role sr join auth.users u on u.id = sr.user_id
          where sr.operator_id = a.operator_id and sr.user_id = m.user_id and sr.role = 'owner'
            and u.email <> '' and u.deleted_at is null)
       and not exists (
         select 1 from private.support_mail e join public.support_access ea on ea.id = e.access_id
          where e.user_id = m.user_id and ea.operator_id = a.operator_id
            and (e.event_at, e.id) < (m.event_at, m.id)
            and e.event_at > now() - interval '3 days'
            and (e.state = 'queued' or (e.state = 'sending' and e.claimed_at > now() - interval '10 minutes')))
     order by m.event_at, m.id
     limit 1
       for update of m skip locked
  ), taken as (
    update private.support_mail m
       set state = 'sending', attempts = m.attempts + 1, claimed_at = now(), not_before = null
      from next
     where m.id = next.id
    returning m.*
  )
  select t.id, t.kind, t.attempts, u.email::text, o.name, o.timezone,
         (select coalesce(sp.display_name, au.email::text)
            from public.staff_role asr
            join auth.users au on au.id = asr.user_id
            left join public.staff_profile sp on sp.user_id = asr.user_id
           where asr.operator_id = a.operator_id
             and asr.user_id = case when t.kind = 'ended' then a.ended_by when t.kind <> 'expired' then a.granted_by end),
         a.granted_at, a.valid_until, a.ended_at
    from taken t
    join public.support_access a on a.id = t.access_id
    join public.operator o on o.id = a.operator_id
    join auth.users u on u.id = t.user_id
$$;

comment on function private.claim_support_mail() is
  'The engine takes the next support access email to send (server#198). Only a caller that got a row may send, once.';

-- The outcome of a claimed mail. 'queued': certainly not taken by the mail
-- server, to be tried again after p_retry_after.
create function private.finish_support_mail(p_id bigint, p_state text, p_retry_after interval default null)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  update private.support_mail m
     set state = p_state,
         not_before = case when p_state = 'queued' then now() + p_retry_after end,
         finished_at = case when p_state <> 'queued' then now() end
   where m.id = p_id and m.state = 'sending'
$$;

create function private.purge_support_mails()
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  delete from private.support_mail where event_at < now() - interval '7 days'
$$;

select cron.schedule('buspilot-purge-support-mails', '7 19 * * *', 'select private.purge_support_mails()');

revoke execute on function
  private.queue_support_mail(uuid, uuid, text, timestamptz),
  private.queue_expired_support_mails(uuid),
  private.support_access_mail(),
  private.claim_support_mail(),
  private.finish_support_mail(bigint, text, interval),
  private.purge_support_mails()
from public, anon, authenticated;

grant execute on function
  private.queue_expired_support_mails(uuid),
  private.claim_support_mail(),
  private.finish_support_mail(bigint, text, interval),
  private.purge_support_mails()
to service_role;
