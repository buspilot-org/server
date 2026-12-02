-- Rider retention (server#99, 20261217100000_rider_retention.sql): delivered
-- alerts count as activity, the warning before the 90-day purge is listed
-- and claimed once per period, and the purge itself is unchanged.
-- Uses the demo operator from seed.sql (Asia/Tokyo): audience 601, stop 202.
begin;
create extension if not exists pgtap with schema extensions;
select plan(27);

-- Rider devices (last seen, relative to now):
--   a: member, push token, 85 days      → warned
--   b: member, no push token, 85 days   → not warned (nothing to send to)
--   c: push token, nothing followed     → not warned (nothing to lose)
--   d: revoked membership only, 85 days → not warned
--   e: member, push token, 80 days      → not yet; gets an alert
--   f: follows a stop, push token, 85 d → warned
--   g: member, push token, 91 days      → removed by the purge
--   h: member, push token, 2 hours      → active
-- (g and h: IDs ending in 7 and 8.)
insert into auth.users (id, is_anonymous)
select ('f9900000-0000-4000-8000-00000000000' || x)::uuid, true
  from unnest(array['a', 'b', 'c', 'd', 'e', 'f', '7', '8']) x;
insert into public.device (id, push_token, language, last_seen_at) values
  ('f9900000-0000-4000-8000-00000000000a', 'fid-a', 'ja', now() - interval '85 days'),
  ('f9900000-0000-4000-8000-00000000000b', null, 'ja', now() - interval '85 days'),
  ('f9900000-0000-4000-8000-00000000000c', 'fid-c', 'ja', now() - interval '85 days'),
  ('f9900000-0000-4000-8000-00000000000d', 'fid-d', 'ja', now() - interval '85 days'),
  ('f9900000-0000-4000-8000-00000000000e', 'fid-e', 'en', now() - interval '80 days'),
  ('f9900000-0000-4000-8000-00000000000f', 'fid-f', 'en', now() - interval '85 days'),
  ('f9900000-0000-4000-8000-000000000007', 'fid-g', 'ja', now() - interval '91 days'),
  ('f9900000-0000-4000-8000-000000000008', 'fid-h', 'ja', now() - interval '2 hours');
insert into public.membership (operator_id, device_id, audience_id, revoked_at)
select 'd0000000-0000-4000-8000-000000000001', d::uuid, 'd0000000-0000-4000-8000-000000000601', r
  from (values
    ('f9900000-0000-4000-8000-00000000000a', null::timestamptz),
    ('f9900000-0000-4000-8000-00000000000b', null),
    ('f9900000-0000-4000-8000-00000000000d', now() - interval '100 days'),
    ('f9900000-0000-4000-8000-00000000000e', null),
    ('f9900000-0000-4000-8000-000000000007', null),
    ('f9900000-0000-4000-8000-000000000008', null)) v(d, r);
insert into public.subscription (operator_id, device_id, stop_id) values
  ('d0000000-0000-4000-8000-000000000001', 'f9900000-0000-4000-8000-00000000000f', 'd0000000-0000-4000-8000-000000000202');

-- 10:00 and 00:00 JST on today's UTC date.
create temporary table t_at as
select date_trunc('day', now()) + interval '1 hour' as day, date_trunc('day', now()) + interval '15 hours' as night;
grant select on t_at to authenticated;

-- =============================================================================
-- When the purge removes a device
-- =============================================================================
select is(private.device_removal_at('2026-01-01 10:00Z'), '2026-04-01 18:17Z'::timestamptz,
  'removal: the first daily purge run (18:17 UTC) after 90 days, same day');
select is(private.device_removal_at('2026-01-01 20:00Z'), '2026-04-02 18:17Z'::timestamptz,
  'removal: the next day when the 90 days end after that day''s run');

-- =============================================================================
-- Who is warned
-- =============================================================================
select set_eq(
  $$ select device_id from private.retention_warnings_due(500, (select day from t_at)) $$,
  array['f9900000-0000-4000-8000-00000000000a', 'f9900000-0000-4000-8000-00000000000f']::uuid[],
  'warned: push token, a follow or active membership, 83–90 days unused');
select is_empty(
  $$ select device_id from private.retention_warnings_due(500, (select night from t_at)) $$,
  'nobody is warned at night (operator time zone)');
select is(
  (select row(timezone, removal_at, push_token, language)::text from private.retention_warnings_due(500, (select day from t_at))
    where device_id = 'f9900000-0000-4000-8000-00000000000a'),
  (select row('Asia/Tokyo', private.device_removal_at(last_seen_at), 'fid-a', 'ja')::text from public.device
    where id = 'f9900000-0000-4000-8000-00000000000a'),
  'the warning carries the removal time, push token, language and the operator''s time zone');
select is((select count(*)::int from private.retention_warnings_due(1, (select day from t_at))), 1, 'at most p_limit rows');

-- =============================================================================
-- Claimed once per period
-- =============================================================================
select isnt(
  private.claim_retention_warning('f9900000-0000-4000-8000-00000000000a',
    (select last_seen_at from public.device where id = 'f9900000-0000-4000-8000-00000000000a')),
  null, 'the first claim gets the mark');
select is(
  private.claim_retention_warning('f9900000-0000-4000-8000-00000000000a',
    (select last_seen_at from public.device where id = 'f9900000-0000-4000-8000-00000000000a')),
  null, 'a second claim (another engine process) gets nothing');
select set_eq(
  $$ select device_id from private.retention_warnings_due(500, (select day from t_at)) $$,
  array['f9900000-0000-4000-8000-00000000000f']::uuid[],
  'a warned device is not listed again');
select is(
  private.claim_retention_warning('f9900000-0000-4000-8000-00000000000f', now() - interval '1 day'),
  null, 'no claim when the device was active meanwhile (other last_seen_at)');

-- Release: only with the mark the claim returned.
create temporary table t_mark as
select private.claim_retention_warning('f9900000-0000-4000-8000-00000000000f',
  (select last_seen_at from public.device where id = 'f9900000-0000-4000-8000-00000000000f')) as mark;
select private.release_retention_warning('f9900000-0000-4000-8000-00000000000f', now() - interval '1 day');
select isnt((select retention_warned_at from public.device where id = 'f9900000-0000-4000-8000-00000000000f'), null,
  'release with another mark keeps the claim');
select private.release_retention_warning('f9900000-0000-4000-8000-00000000000f', (select mark from t_mark));
select is((select retention_warned_at from public.device where id = 'f9900000-0000-4000-8000-00000000000f'), null,
  'release with the claim''s mark clears it (tried again later)');

-- =============================================================================
-- Riders cannot change the mark; activity clears it
-- =============================================================================
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9900000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);
update public.device set retention_warned_at = null where id = 'f9900000-0000-4000-8000-00000000000a';
update public.device set retention_warned_at = now() where id = 'f9900000-0000-4000-8000-00000000000a';
reset role;
select is(
  (select retention_warned_at is not null and last_seen_at < now() - interval '84 days' from public.device where id = 'f9900000-0000-4000-8000-00000000000a'),
  true, 'a rider update of retention_warned_at alone changes nothing');

set local role authenticated;
-- The rider app opens: touches last_seen_at.
update public.device set last_seen_at = now() where id = 'f9900000-0000-4000-8000-00000000000a';
reset role;
select is((select retention_warned_at from public.device where id = 'f9900000-0000-4000-8000-00000000000a'), null,
  'opening the app clears the mark (a new period)');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9900000-0000-4000-8000-00000000000c", "role": "authenticated", "is_anonymous": true}', true);
update public.device set retention_warned_at = now(), last_seen_at = last_seen_at where id = 'f9900000-0000-4000-8000-00000000000c';
reset role;
select is((select retention_warned_at from public.device where id = 'f9900000-0000-4000-8000-00000000000c'), null,
  'a rider cannot set the mark to skip the warning');

-- =============================================================================
-- Delivered alerts count as activity
-- =============================================================================
select isnt(
  private.claim_retention_warning('f9900000-0000-4000-8000-00000000000e',
    (select last_seen_at from public.device where id = 'f9900000-0000-4000-8000-00000000000e')),
  null, 'e claimed (to see the alert clear it)');
create temporary table t_h as select last_seen_at from public.device where id = 'f9900000-0000-4000-8000-000000000008';
select is(
  private.touch_devices_on_alert(array[
    'f9900000-0000-4000-8000-00000000000e', 'f9900000-0000-4000-8000-000000000008',
    'f9900000-0000-4000-8000-0000000000ff']::uuid[]),
  1, 'an alert refreshes a device not seen for a day; one seen today and unknown IDs are left alone');
select is((select last_seen_at from public.device where id = 'f9900000-0000-4000-8000-00000000000e'), now(),
  'the alerted device is seen now (never later)');
select is((select last_seen_at from public.device where id = 'f9900000-0000-4000-8000-000000000008'), (select last_seen_at from t_h),
  'at most once a day: a device seen 2 hours ago is not written');
select is((select retention_warned_at from public.device where id = 'f9900000-0000-4000-8000-00000000000e'), null,
  'an alert clears the warning mark too');
select is(private.touch_devices_on_alert(array['f9900000-0000-4000-8000-00000000000e']::uuid[]), 0,
  'a second alert the same day writes nothing');

-- =============================================================================
-- The 90-day purge is unchanged
-- =============================================================================
-- e gets an alert every day; pretend 89 days passed since it was last
-- refreshed, then an alert came: it survives.
update public.device set last_seen_at = now() - interval '89 days' where id = 'f9900000-0000-4000-8000-00000000000e';
select private.touch_devices_on_alert(array['f9900000-0000-4000-8000-00000000000e']::uuid[]);
select lives_ok($$ select private.purge_expired_data() $$, 'the retention job runs');
select ok(exists (select 1 from public.device where id = 'f9900000-0000-4000-8000-00000000000e'),
  'a device that still gets alerts is kept');
select ok(not exists (select 1 from auth.users where id = 'f9900000-0000-4000-8000-000000000007')
      and not exists (select 1 from public.membership where device_id = 'f9900000-0000-4000-8000-000000000007'),
  'an unused device is removed after 90 days, with its memberships');
select ok(exists (select 1 from public.device where id = 'f9900000-0000-4000-8000-00000000000f'),
  'a warned device is kept until its 90 days end');

-- =============================================================================
-- Privileges
-- =============================================================================
select ok(
  not has_function_privilege('authenticated', 'private.touch_devices_on_alert(uuid[])', 'execute')
  and not has_function_privilege('anon', 'private.claim_retention_warning(uuid, timestamptz)', 'execute')
  and not has_function_privilege('authenticated', 'private.retention_warnings_due(integer, timestamptz)', 'execute'),
  'riders cannot call the retention functions');
select ok(
  has_function_privilege('service_role', 'private.touch_devices_on_alert(uuid[])', 'execute')
  and has_function_privilege('service_role', 'private.retention_warnings_due(integer, timestamptz)', 'execute')
  and has_function_privilege('service_role', 'private.claim_retention_warning(uuid, timestamptz)', 'execute')
  and has_function_privilege('service_role', 'private.release_retention_warning(uuid, timestamptz)', 'execute'),
  'the engine (service role) can');

select * from finish();
rollback;
