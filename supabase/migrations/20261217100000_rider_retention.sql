-- Rider retention (server#99): delivered alerts count as activity, and a
-- rider is warned once before the 90-day purge removes their follows.
--
-- The 90-day rule itself is unchanged (private.purge_expired_data deletes a
-- rider device, its follows, memberships and notices 90 days after
-- device.last_seen_at). What changes is what counts as activity:
--
-- - Opening the rider app (as before: the app touches last_seen_at).
-- - An alert FCM accepted for the device: the engine refreshes last_seen_at,
--   at most once a day per device, in batches
--   (private.touch_devices_on_alert). A device that still gets alerts is
--   never deleted; only abandoned installs are.
--
-- About 7 days before the purge, the engine sends one warning push (ja/en):
-- your followed stops will be removed on <date>; open Buspilot to keep them.
-- Only to devices with a push token and at least one follow or active
-- membership, during the day, once per period: device.retention_warned_at
-- records it and is cleared when the device is active again. The database
-- only lists who is due (private.retention_warnings_due) and records the
-- claim (private.claim_retention_warning); the engine sends. The database
-- makes no outbound calls.

-- -----------------------------------------------------------------------------
-- Bookkeeping
-- -----------------------------------------------------------------------------

alter table public.device add column retention_warned_at timestamptz;

comment on column public.device.retention_warned_at is
  'When the engine sent the warning before the 90-day purge (server#99). Cleared when last_seen_at moves forward (the device is active again). Set by the engine only; riders cannot change it.';

-- Riders may not set or clear the warning mark (the "own device" policy lets
-- them update their row); activity clears it. Runs after
-- device_clamp_last_seen (triggers fire in name order), so a clamped
-- last_seen_at is compared.
create function private.device_retention_warning()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if current_user in ('anon', 'authenticated') then
      new.retention_warned_at := null;
    end if;
    return new;
  end if;
  if current_user in ('anon', 'authenticated') then
    new.retention_warned_at := old.retention_warned_at;
  end if;
  if new.last_seen_at > old.last_seen_at then
    new.retention_warned_at := null;
  end if;
  return new;
end;
$$;

create trigger device_retention_warning
  before insert or update on public.device
  for each row execute function private.device_retention_warning();

-- -----------------------------------------------------------------------------
-- When the purge removes a device
-- -----------------------------------------------------------------------------

-- The purge job runs daily at 18:17 UTC (03:17 JST, cron
-- 'buspilot-purge-expired-data', 20261123111634_retention.sql) and deletes
-- devices with last_seen_at < now() - 90 days. So a device is removed by the
-- first run after last_seen_at + 90 days. pg_cron starts a little after
-- 18:17:00, so 90 days ending up to 10 minutes after 18:17 count for that
-- run: the date told to the rider is never later than the real one. Keep in
-- step with that schedule. Computed in UTC, independent of the session time
-- zone.
create function private.device_removal_at(p_last_seen_at timestamptz)
returns timestamptz
language sql
immutable
set search_path = ''
as $$
  select ((((p_last_seen_at at time zone 'UTC') + interval '90 days' - interval '18 hours 27 minutes')::date + 1)
          + time '18:17') at time zone 'UTC';
$$;

comment on function private.device_removal_at(timestamptz) is
  'When the daily purge removes a rider device last seen at the given time (the first 18:17 UTC run after 90 days).';

-- -----------------------------------------------------------------------------
-- Delivered alerts count as activity
-- -----------------------------------------------------------------------------

-- The engine calls this in batches with the devices FCM accepted an alert
-- for. At most once a day per device: a device seen in the last 24 hours is
-- left alone. Never moves last_seen_at into the future (now(), and the
-- device_clamp_last_seen trigger). Returns how many devices were refreshed.
create function private.touch_devices_on_alert(p_device_ids uuid[])
returns integer
language sql
security definer
set search_path = ''
as $$
  with touched as (
    update public.device
       set last_seen_at = now()
     where id = any (p_device_ids)
       and last_seen_at < now() - interval '1 day'
    returning 1
  )
  select count(*)::integer from touched;
$$;

-- -----------------------------------------------------------------------------
-- Warning before the purge
-- -----------------------------------------------------------------------------

-- Devices due for the warning: last seen more than 83 days ago (about 7 days
-- before removal) and not removed yet, not warned in this period, with a push
-- token and at least one follow or active membership. Only while it is
-- daytime (09:00–19:59) in the time zone of an operator the device follows or
-- belongs to (Asia/Tokyo if none, or if the operator's zone is not a valid
-- name), so nobody is woken at night; the engine asks again later. Not once
-- the day before removal (the day the rider is asked to open the app by) has
-- passed there. Oldest first, at most p_limit rows. p_now: tests only.
create function private.retention_warnings_due(p_limit integer default 500, p_now timestamptz default now())
returns table (
  device_id uuid,
  push_token text,
  language text,
  last_seen_at timestamptz,
  removal_at timestamptz,
  timezone text
)
language sql
stable
security definer
set search_path = ''
as $$
  select d.id, d.push_token, d.language, d.last_seen_at,
         private.device_removal_at(d.last_seen_at), tz.timezone
    from public.device d
    cross join lateral (
      select coalesce(
        (select o.timezone
           from public.operator o
          where o.id in (
                  select s.operator_id from public.subscription s where s.device_id = d.id
                  union
                  select m.operator_id from public.membership m where m.device_id = d.id and m.revoked_at is null)
            and o.timezone in (select n.name from pg_catalog.pg_timezone_names n)
          order by o.timezone
          limit 1),
        'Asia/Tokyo') as timezone
    ) tz
   where d.retention_warned_at is null
     and d.push_token is not null and d.push_token <> ''
     and d.last_seen_at < p_now - interval '83 days'
     and d.last_seen_at >= p_now - interval '90 days'
     and (exists (select 1 from public.subscription s where s.device_id = d.id)
          or exists (select 1 from public.membership m where m.device_id = d.id and m.revoked_at is null))
     and extract(hour from p_now at time zone tz.timezone) between 9 and 19
     and (private.device_removal_at(d.last_seen_at) at time zone tz.timezone)::date - 1
         >= (p_now at time zone tz.timezone)::date
   order by d.last_seen_at
   limit greatest(p_limit, 0);
$$;

-- Marks the warning as sent and returns the mark. (An alert delivered right
-- after the claim clears the mark again; the rider then gets a warning that
-- was no longer needed, which is harmless.) Only a caller that got a
-- mark may push. Null if another engine process claimed it, or the device was
-- active or removed meanwhile (last_seen_at no longer the one the warning was
-- built for).
create function private.claim_retention_warning(p_device_id uuid, p_last_seen_at timestamptz)
returns timestamptz
language sql
security definer
set search_path = ''
as $$
  with claimed as (
    update public.device
       set retention_warned_at = now()
     where id = p_device_id
       and retention_warned_at is null
       and last_seen_at = p_last_seen_at
    returning retention_warned_at
  )
  select retention_warned_at from claimed;
$$;

-- A send that failed for a reason that may pass (network, FCM unavailable):
-- the claim (the mark claim_retention_warning returned) is released so a
-- later run tries again.
create function private.release_retention_warning(p_device_id uuid, p_warned_at timestamptz)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.device
     set retention_warned_at = null
   where id = p_device_id
     and retention_warned_at = p_warned_at;
$$;

-- Engine only (service role).
revoke execute on function
  private.device_retention_warning(),
  private.device_removal_at(timestamptz),
  private.touch_devices_on_alert(uuid[]),
  private.retention_warnings_due(integer, timestamptz),
  private.claim_retention_warning(uuid, timestamptz),
  private.release_retention_warning(uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function
  private.device_removal_at(timestamptz),
  private.touch_devices_on_alert(uuid[]),
  private.retention_warnings_due(integer, timestamptz),
  private.claim_retention_warning(uuid, timestamptz),
  private.release_retention_warning(uuid, timestamptz)
  to service_role;
