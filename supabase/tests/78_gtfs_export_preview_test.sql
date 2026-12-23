-- gtfs_export_preview() (office#32, 20270217100000_gtfs_export_preview.sql).
begin;
create extension if not exists pgtap with schema extensions;
select plan(8);

insert into auth.users (id, email, is_anonymous) values
  ('fe000000-0000-4000-8000-0000000000e1', 'editor-preview@example.test', false),
  ('fe000000-0000-4000-8000-0000000000e2', 'nobody-preview@example.test', false);
insert into public.operator (id, slug, name, default_visibility) values
  ('fe000000-0000-4000-8000-000000000001', 'gtfs-preview', '{"ja": "町"}', 'invited_eta');
insert into public.staff_role (operator_id, user_id, role) values
  ('fe000000-0000-4000-8000-000000000001', 'fe000000-0000-4000-8000-0000000000e1', 'editor');
-- Route 1 public, route 2 the school's; stop 2 is on both, stop 3 the school's, stop 4 unused.
insert into public.route (id, operator_id, name, visibility) values
  ('fe100000-0000-4000-8000-000000000001', 'fe000000-0000-4000-8000-000000000001', '{"ja": "循環"}', 'public'),
  ('fe100000-0000-4000-8000-000000000002', 'fe000000-0000-4000-8000-000000000001', '{"ja": "園"}', null);
insert into public.stop (id, operator_id, name, location)
select ('fe200000-0000-4000-8000-00000000000' || n)::uuid, 'fe000000-0000-4000-8000-000000000001', jsonb_build_object('ja', 'S' || n), 'SRID=4326;POINT(135.7 35.0)'
  from generate_series(1, 5) n;
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('fe300000-0000-4000-8000-000000000001', 'fe000000-0000-4000-8000-000000000001', 'fe100000-0000-4000-8000-000000000001', 'P1'),
  ('fe300000-0000-4000-8000-000000000002', 'fe000000-0000-4000-8000-000000000001', 'fe100000-0000-4000-8000-000000000002', 'P2');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
select 'fe000000-0000-4000-8000-000000000001', ('fe300000-0000-4000-8000-00000000000' || p)::uuid, q, ('fe200000-0000-4000-8000-00000000000' || s)::uuid, q * 60, q * 60
  from (values (1, 1, 1), (1, 2, 2), (2, 1, 2), (2, 2, 3)) v(p, q, s);
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  ('fe400000-0000-4000-8000-000000000001', 'fe000000-0000-4000-8000-000000000001', '平日', 31, current_date - 100, current_date + 100);
insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time)
select 'fe000000-0000-4000-8000-000000000001', p.id, 'fe400000-0000-4000-8000-000000000001', 28800 from public.trip_pattern p where p.id::text like 'fe300000-%';

-- Route 3: public, but its timetable has ended. Route 4: public, one stop only.
insert into public.route (id, operator_id, name, visibility)
select ('fe100000-0000-4000-8000-00000000000' || n)::uuid, 'fe000000-0000-4000-8000-000000000001', '{"ja": "x"}', 'public' from generate_series(3, 4) n;
insert into public.trip_pattern (id, operator_id, route_id, name)
select ('fe300000-0000-4000-8000-00000000000' || n)::uuid, 'fe000000-0000-4000-8000-000000000001', ('fe100000-0000-4000-8000-00000000000' || n)::uuid, 'P' from generate_series(3, 4) n;
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
select 'fe000000-0000-4000-8000-000000000001', ('fe300000-0000-4000-8000-00000000000' || p)::uuid, q, ('fe200000-0000-4000-8000-00000000000' || s)::uuid, q * 60, q * 60
  from (values (3, 1, 4), (3, 2, 5), (4, 1, 5)) v(p, q, s);
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  ('fe400000-0000-4000-8000-000000000002', 'fe000000-0000-4000-8000-000000000001', '旧', 127, current_date - 100, current_date - 5);
insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time) values
  ('fe000000-0000-4000-8000-000000000001', 'fe300000-0000-4000-8000-000000000003', 'fe400000-0000-4000-8000-000000000002', 28800),
  ('fe000000-0000-4000-8000-000000000001', 'fe300000-0000-4000-8000-000000000004', 'fe400000-0000-4000-8000-000000000001', 28800);

create function pg_temp.preview() returns text language sql as $$
  select string_agg(kind || right(id::text, 1), ',' order by kind, id) from public.gtfs_export_preview('fe000000-0000-4000-8000-000000000001')
$$;
grant execute on function pg_temp.preview() to authenticated;

select ok(not has_function_privilege('anon', 'public.gtfs_export_preview(uuid)', 'execute'), 'anon may not run it');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "fe000000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select is(pg_temp.preview(), 'route1,stop1,stop2', 'staff see the public route and its stops only, without an ended timetable or a single stop');
select set_config('request.jwt.claims', '{"sub": "fe000000-0000-4000-8000-0000000000e2", "role": "authenticated"}', true);
select is(pg_temp.preview(), null, 'someone else sees nothing');
reset role;
update public.route set active = false where id = 'fe100000-0000-4000-8000-000000000001';
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "fe000000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select is(pg_temp.preview(), null, 'an inactive route is not published');
reset role;
update public.route set active = true, visibility = 'invited_map' where id = 'fe100000-0000-4000-8000-000000000001';
set local role authenticated;
select is(pg_temp.preview(), null, 'nor one that needs an invitation');
reset role;
update public.service_calendar set end_date = current_date + 100 where id = 'fe400000-0000-4000-8000-000000000002';
set local role authenticated;
select is(pg_temp.preview(), 'route3,stop4,stop5', 'a timetable that runs again is back');
reset role;
update public.service_calendar set start_date = current_date + 95, end_date = current_date + 200 where id = 'fe400000-0000-4000-8000-000000000002';
set local role authenticated;
select is(pg_temp.preview(), null, 'one that starts after the 90 days is not in it yet');
reset role;
update public.service_calendar set start_date = current_date + 60 where id = 'fe400000-0000-4000-8000-000000000002';
set local role authenticated;
select is(pg_temp.preview(), 'route3,stop4,stop5', 'an upcoming one is');
reset role;
select * from finish();
rollback;
