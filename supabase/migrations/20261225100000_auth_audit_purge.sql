-- Purge Supabase Auth's audit log after 30 days (server#145).
--
-- auth.audit_log_entries gets a row for each sign-up, token refresh and
-- similar event, with the user's ID (for riders: the anonymous device
-- user). Supabase has no cleanup for it, so rows stayed after a device was
-- deleted ("delete my data", the 90-day purge), against the privacy policy.
-- The daily purge now deletes rows older than 30 days. The same on
-- self-hosted Supabase. The table has no index on created_at (Supabase owns it), so
-- the delete scans it once a day: fine at our size (about 24 token
-- refreshes per active device and day). The rest of the function is unchanged.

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
