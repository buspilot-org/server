-- GTFS publishing (server#44, 20270216100000_gtfs_publication.sql): who may
-- change the settings, and that only public routes are ever in the scope.
begin;
create extension if not exists pgtap with schema extensions;
select plan(51);

insert into auth.users (id, email, is_anonymous) values
  ('fc000000-0000-4000-8000-0000000000a1', 'owner-gtfs@example.test', false),
  ('fc000000-0000-4000-8000-0000000000e1', 'editor-gtfs@example.test', false),
  ('fc000000-0000-4000-8000-0000000000a2', 'other-gtfs@example.test', false);
insert into public.operator (id, slug, name, default_visibility) values
  ('fc000000-0000-4000-8000-000000000001', 'gtfs-town', '{"ja": "町"}', 'public'),
  ('fc000000-0000-4000-8000-000000000002', 'gtfs-school', '{"ja": "園"}', 'invited_eta');
insert into public.staff_role (operator_id, user_id, role) values
  ('fc000000-0000-4000-8000-000000000001', 'fc000000-0000-4000-8000-0000000000a1', 'owner'),
  ('fc000000-0000-4000-8000-000000000001', 'fc000000-0000-4000-8000-0000000000e1', 'editor'),
  ('fc000000-0000-4000-8000-000000000002', 'fc000000-0000-4000-8000-0000000000a2', 'owner');

-- Town (default public): 1 null visibility, 2 school route, 3 inactive, 4 public
-- with an archived pattern. School (default invited): 5 null visibility, 6 public.
insert into public.route (id, operator_id, name, visibility, active)
select ('fc100000-0000-4000-8000-00000000000' || n)::uuid, ('fc000000-0000-4000-8000-00000000000' || op)::uuid,
       jsonb_build_object('ja', 'R' || n), vis::public.route_visibility, act
  from (values (1, 1, null, true), (2, 1, 'invited_eta', true), (3, 1, 'public', false), (4, 1, 'public', true),
               (5, 2, null, true), (6, 2, 'public', true)) v(n, op, vis, act);
insert into public.trip_pattern (id, operator_id, route_id, name)
select ('fc300000-0000-4000-8000-00000000000' || n)::uuid, operator_id, id, 'P'
  from public.route r, lateral (select right(r.id::text, 1) n) x where r.id::text like 'fc100000-%';
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date, skip_national_holidays) values
  ('fc400000-0000-4000-8000-000000000001', 'fc000000-0000-4000-8000-000000000001', '平日', 31, '2026-04-01', '2027-01-15', true),
  ('fc400000-0000-4000-8000-000000000002', 'fc000000-0000-4000-8000-000000000002', '毎日', 127, '2026-04-01', '2027-03-31', false),
  ('fc400000-0000-4000-8000-000000000003', 'fc000000-0000-4000-8000-000000000001', '学校', 31, '2026-04-01', '2027-03-31', true);
insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type) values
  ('fc000000-0000-4000-8000-000000000001', 'fc400000-0000-4000-8000-000000000001', '2026-12-29', '2027-01-03', 'removed'),
  ('fc000000-0000-4000-8000-000000000001', 'fc400000-0000-4000-8000-000000000001', '2026-12-30', '2026-12-30', 'added'),
  ('fc000000-0000-4000-8000-000000000001', 'fc400000-0000-4000-8000-000000000001', '2027-01-23', '2027-01-23', 'added');
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time)
select ('fc500000-0000-4000-8000-00000000000' || right(p.id::text, 1))::uuid, p.operator_id, p.id,
       case when right(p.id::text, 1) = '2' then 'fc400000-0000-4000-8000-000000000003'::uuid
            when p.operator_id::text like '%1' then 'fc400000-0000-4000-8000-000000000001'::uuid
            else 'fc400000-0000-4000-8000-000000000002'::uuid end, 28800
  from public.trip_pattern p where p.id::text like 'fc300000-%';
-- An archived pattern normally has no trips (trip_pattern_archive_guard); the
-- scope must leave it out all the same.
set constraints all immediate;
alter table public.trip_pattern disable trigger user;
update public.trip_pattern set archived_at = now() where id = 'fc300000-0000-4000-8000-000000000004';
set constraints all immediate;
alter table public.trip_pattern enable trigger user;

create function pg_temp.scope(n integer) returns text[] language sql as $$
  select coalesce(array_agg(right(route_id::text, 1) order by route_id), '{}')
    from private.gtfs_export_scope(('fc000000-0000-4000-8000-00000000000' || n)::uuid)
$$;

select is((select count(*)::integer from public.trip where pattern_id = 'fc300000-0000-4000-8000-000000000004'), 1, 'the archived pattern still has a trip');
select is(pg_temp.scope(1), '{1}', 'only the public, active route with a pattern in use');
select is(pg_temp.scope(2), '{6}', 'a school publishes only what it made public');
select is((select array_agg(distinct calendar_id::text) from private.gtfs_export_days('fc000000-0000-4000-8000-000000000001', '2026-12-24', '2027-01-31')),
  '{fc400000-0000-4000-8000-000000000001}', 'the school route''s calendar is not exported');
update public.operator set default_visibility = 'invited_eta' where id = 'fc000000-0000-4000-8000-000000000001';
select is(pg_temp.scope(1), '{}', 'a route without its own visibility follows the operator');
update public.operator set default_visibility = 'public' where id = 'fc000000-0000-4000-8000-000000000001';
update public.operator set source = 'import' where id = 'fc000000-0000-4000-8000-000000000001';
select is(pg_temp.scope(1), '{}', 'an imported operator is not published again');
update public.operator set source = 'office' where id = 'fc000000-0000-4000-8000-000000000001';

create function pg_temp.day(d date) returns text language sql as $$
  select coalesce((select format('regular=%s runs=%s', regular, runs)
    from private.gtfs_export_days('fc000000-0000-4000-8000-000000000001', '2026-12-24', '2027-01-31') where day = d), 'none')
$$;
select is(pg_temp.day('2026-12-24'), 'regular=t runs=t', 'a normal weekday');
select is(pg_temp.day('2026-12-26'), 'none', 'a Saturday');
select is(pg_temp.day('2026-12-29'), 'regular=t runs=f', 'a removed day');
select is(pg_temp.day('2026-12-30'), 'regular=t runs=t', 'added wins over removed');
update public.service_calendar set weekdays = 96, skip_national_holidays = false, run_on_national_holidays = true where id = 'fc400000-0000-4000-8000-000000000001';
select is(pg_temp.day('2027-01-11'), 'regular=f runs=t', '土日祝: a Monday holiday is an extra day in calendar_dates.txt (server#484)');
select is(pg_temp.day('2027-01-01'), 'none', '… not one the operator removed');
update public.service_calendar set weekdays = 31, run_on_national_holidays = false, skip_national_holidays = true where id = 'fc400000-0000-4000-8000-000000000001';
select is(pg_temp.day('2027-01-11'), 'regular=t runs=f', 'a national holiday');
select is(pg_temp.day('2027-01-23'), 'regular=f runs=t', 'an added day after the calendar''s end');
select is(pg_temp.day('2027-01-18'), 'none', 'after the calendar''s end');

-- Settings.
select ok(private.is_corporate_number('7000012050002'), 'a valid corporate number');
select ok(not private.is_corporate_number('1000012050002'), 'a wrong check digit');
select ok(not private.is_corporate_number('700001205000'), 'too short');
select ok(not has_table_privilege('anon', 'public.gtfs_publication', 'select'), 'anon reads no settings');
select ok(not has_function_privilege(r, f, 'execute'), r || ' may not run ' || f)
  from unnest(array['anon', 'authenticated']) r,
       unnest(array['private.gtfs_export_scope(uuid)', 'private.gtfs_export_days(uuid, date, date)', 'private.gtfs_publishing_on(uuid)']) f;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "fc000000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select throws_ok($$ insert into public.gtfs_publication (operator_id) values ('fc000000-0000-4000-8000-000000000001') $$, '42501', null, 'an editor may not add the settings');
select set_config('request.jwt.claims', '{"sub": "fc000000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select lives_ok($$ insert into public.gtfs_publication (operator_id, website) values ('fc000000-0000-4000-8000-000000000001', 'https://example.org/') $$, 'an owner adds the settings');
select is((select enabled::text || ' ' || licence from public.gtfs_publication), 'false CC-BY-4.0', 'off by default, CC BY 4.0');
select ok((select feed_code ~ '^[0-9a-hjkmnp-tv-z]{7}$' from public.gtfs_publication), 'with a feed code');
select throws_ok($$ update public.gtfs_publication set corporate_number = '1000012050002' $$, '23514', null, 'a wrong corporate number');
select throws_ok($$ insert into public.gtfs_publication (operator_id) values ('fc000000-0000-4000-8000-000000000002') $$, '42501', null, 'not for another operator');
select throws_ok($$ update public.gtfs_publication set feed_code = '0000000' $$, '42501', null, 'the feed code never changes');
select throws_ok($$ update public.gtfs_publication set website = 'https://example.org/バス' $$, '23514', null, 'an address must be percent-encoded');
select throws_ok($$ update public.gtfs_publication set website = 'https://"' $$, '23514', null, 'an address needs a host');
select throws_ok($$ update public.gtfs_publication set phone = '0781234567' $$, '23514', null, 'a phone number needs hyphens');
select throws_ok($$ update public.gtfs_publication set website = 'https://-.example.org/' $$, '23514', null, 'and a real one');
select throws_ok($$ update public.gtfs_publication set contact_email = 'a..b@example.org' $$, '23514', null, 'no two dots in an email address');
select throws_ok($$ update public.gtfs_publication set phone = '1-2' $$, '23514', null, 'and an area code');
select throws_ok($$ update public.gtfs_publication set contact_email = '日本@例え.jp' $$, '23514', null, 'an email address in ASCII');
select lives_ok($$ update public.gtfs_publication set enabled = true, phone = '078-123-4567', corporate_number = '7000012050002' $$, 'an owner switches it on');
select set_config('request.jwt.claims', '{"sub": "fc000000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
update public.gtfs_publication set enabled = false;
select is((select enabled from public.gtfs_publication), true, 'an editor reads the settings but changes nothing');
select set_config('request.jwt.claims', '{"sub": "fc000000-0000-4000-8000-0000000000a2", "role": "authenticated"}', true);
select is((select count(*)::integer from public.gtfs_publication), 0, 'another operator''s staff do not see them');
reset role;
-- Buspilot support under a grant works as an editor: reads, never writes.
insert into private.support_agent (user_id) values ('fc000000-0000-4000-8000-0000000000a2');
insert into public.support_access (operator_id, granted_at, valid_until) values
  ('fc000000-0000-4000-8000-000000000001', now(), now() + interval '7 days');
set local role authenticated;
update public.gtfs_publication set enabled = false;
select is((select enabled from public.gtfs_publication where operator_id = 'fc000000-0000-4000-8000-000000000001'), true, 'support reads the settings but changes nothing');
reset role;

select ok(private.gtfs_publishing_on('fc000000-0000-4000-8000-000000000001'), 'on: switched on, demo plan');
select ok(not private.gtfs_publishing_on('fc000000-0000-4000-8000-000000000002'), 'off without settings');

update public.operator set plan = 'free' where id = 'fc000000-0000-4000-8000-000000000001';
update private.billing_setting set enforce_limits = true;
select ok(not private.gtfs_publishing_on('fc000000-0000-4000-8000-000000000001'), 'off when the plan does not include it');
update private.billing_setting set enforce_limits = false;
update public.gtfs_publication set enabled = false;
select ok(not private.gtfs_publishing_on('fc000000-0000-4000-8000-000000000001'), 'off when switched off');

-- Fares.
select throws_ok($$ update public.route set fare_kind = 'flat' where id = 'fc100000-0000-4000-8000-000000000001' $$, '23514', null, 'a flat fare needs an amount');
select throws_ok($$ update public.route set fare_yen = 200 where id = 'fc100000-0000-4000-8000-000000000001' $$, '23514', null, 'an amount needs a flat fare');
select throws_ok($$ update public.route set fare_kind = 'free', fare_yen = 200 where id = 'fc100000-0000-4000-8000-000000000001' $$, '23514', null, 'free has no amount');
select lives_ok($$ update public.route set fare_kind = 'flat', fare_yen = 200 where id = 'fc100000-0000-4000-8000-000000000001' $$, 'a flat fare');

select * from finish();
rollback;
