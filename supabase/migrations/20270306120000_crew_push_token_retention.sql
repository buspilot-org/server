-- Push targets of the crew that nobody uses any more (server#460).
--
-- A sign-out without a connection reaches neither remove_crew_push() nor
-- Supabase Auth. Its row in auth.sessions stays, without an end, so
-- private.crew_push_valid stays true. The app gives its target up at FCM, but
-- the engine learns that only with the next notice. The same goes for a phone
-- that was lost or an app that was removed.
--
-- The daily purge now also deletes targets of sign-ins not used for 90 days,
-- as long as for rider devices. The app registers its target once per start,
-- so an app that keeps running does not renew the row; but it refreshes its
-- Auth session about every hour while it is open, so that counts too. After a
-- longer break the app registers again when it is started anew. A push that
-- FCM accepted does not count, unlike for riders: a lost phone would keep its
-- target for as long as the office writes notices.

-- As in 20270304140000_late_messages.sql, plus the 90 days.
create or replace function private.purge_crew_messages()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.crew_notice n
   using public.operator o
   where o.id = n.operator_id and n.created_at < now() - make_interval(days => o.shift_log_retention_days);
  with old as (
    delete from public.late_message m
     using public.operator o
     where o.id = m.operator_id and m.created_at < now() - make_interval(days => o.shift_log_retention_days)
    returning m.post_id
  )
  delete from public.post p using old where p.id = old.post_id;
  delete from private.crew_notice_push p where p.at < now() - interval '30 days';
  delete from private.crew_push_token t
   where not private.crew_push_valid(t.session_id, t.user_id, t.operator_id)
      or greatest(
           t.updated_at,
           (select greatest(s.updated_at, s.refreshed_at at time zone 'UTC')
              from auth.sessions s where s.id = t.session_id)
         ) < now() - interval '90 days';
end;
$$;
