-- Timetable alerts of follows by ref (server#174 step 3c):
-- 20270112100000_ref_alerts.sql.
begin;
create extension if not exists pgtap with schema extensions;
select plan(7);

insert into public.operator (id, slug, name, source, default_visibility) values
  ('a5200000-0000-4000-8000-00000000000b', 'ref-alerts-b', '{"ja": "乙町"}', 'import', 'public');
insert into public.gtfs_source (id, organization_id, feed_id, operator_id, feed_key) values
  ('a5200000-0000-4000-8000-0000000000fb', 'refalerts', 'b', 'a5200000-0000-4000-8000-00000000000b', '1234567890123-ab');
insert into auth.users (id, is_anonymous) values ('f5200000-0000-4000-8000-00000000000a', true);
insert into public.device (id) values ('f5200000-0000-4000-8000-00000000000a');
insert into public.subscription (id, operator_id, device_id, scope, feed_key, stop_ref) values
  ('a5230000-0000-4000-8000-000000000001', 'a5200000-0000-4000-8000-00000000000b', 'f5200000-0000-4000-8000-00000000000a',
   'stop', '1234567890123-ab', '1234567890123-ab:S1');

create function pg_temp.claim(p_trip_ref text, p_kind text default 'approaching') returns uuid language sql as $$
  insert into public.alert_delivery (operator_id, subscription_id, trip_ref, service_date, stop_sequence, kind, result)
  values ('a5200000-0000-4000-8000-00000000000b', 'a5230000-0000-4000-8000-000000000001', p_trip_ref, '2027-01-04', 2,
          p_kind::public.alert_kind, 'pending')
  on conflict do nothing
  returning id
$$;

select isnt(pg_temp.claim('1234567890123-ab:T1'), null, 'a pass by ref is claimed');
select is((select trip_ref from public.alert_delivery where subscription_id = 'a5230000-0000-4000-8000-000000000001'),
  '1234567890123-ab:T1', 'with its trip ref');
select is(pg_temp.claim('1234567890123-ab:T1'), null, 'the same pass is claimed once');
select isnt(pg_temp.claim('1234567890123-ab:T2'), null, 'another trip is another pass');
select throws_ok($$ select pg_temp.claim('1234567890123-zz:T1') $$, '23514', null, 'a trip ref of another feed is refused');
select throws_ok($$ select pg_temp.claim('1234567890123-ab:T:1') $$, '23514', null, 'and one that is not canonical');
select throws_ok($$
  insert into public.alert_delivery (operator_id, subscription_id, service_date, stop_sequence, kind, result)
  values ('a5200000-0000-4000-8000-00000000000b', 'a5230000-0000-4000-8000-000000000001', '2027-01-04', 2, 'approaching', 'pending')
$$, '23514', null, 'a timetable pass needs a trip or a trip ref');

select * from finish();
rollback;
