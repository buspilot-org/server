-- Readable public links (server#71, 20270309100000_readable_links.sql): off
-- by default, owners only, which names work, wait or are refused, that a
-- name never goes to another operator, and that answers tell nothing about
-- other operators.
begin;
create extension if not exists pgtap with schema extensions;
select plan(78);

insert into auth.users (id, email, is_anonymous) values
  ('fe000000-0000-4000-8000-0000000000a1', 'owner1-links@example.test', false),
  ('fe000000-0000-4000-8000-0000000000e1', 'editor1-links@example.test', false),
  ('fe000000-0000-4000-8000-0000000000d1', 'driver1-links@example.test', false),
  ('fe000000-0000-4000-8000-0000000000a2', 'owner2-links@example.test', false),
  ('fe000000-0000-4000-8000-0000000000a3', 'owner3-links@example.test', false),
  ('fe000000-0000-4000-8000-0000000000a4', 'owner4-links@example.test', false);
insert into public.operator (id, slug, name, default_visibility)
select ('fe000000-0000-4000-8000-00000000000' || n)::uuid, 'readable-op-' || n, jsonb_build_object('ja', 'O' || n), 'invited_eta'
  from generate_series(1, 4) n;
-- Operator 4 has only a private route and one that is switched off.
insert into public.route (operator_id, name, visibility, active)
select ('fe000000-0000-4000-8000-00000000000' || n)::uuid, jsonb_build_object('ja', 'R' || n), v::public.route_visibility, a
  from (values (1, 'public', true), (2, 'public', true), (3, 'public', true), (4, 'invited_map', true), (4, 'public', false)) r(n, v, a);
insert into public.staff_role (operator_id, user_id, role) values
  ('fe000000-0000-4000-8000-000000000001', 'fe000000-0000-4000-8000-0000000000a1', 'owner'),
  ('fe000000-0000-4000-8000-000000000001', 'fe000000-0000-4000-8000-0000000000e1', 'editor'),
  ('fe000000-0000-4000-8000-000000000001', 'fe000000-0000-4000-8000-0000000000d1', 'driver'),
  ('fe000000-0000-4000-8000-000000000002', 'fe000000-0000-4000-8000-0000000000a2', 'owner'),
  ('fe000000-0000-4000-8000-000000000003', 'fe000000-0000-4000-8000-0000000000a3', 'owner'),
  ('fe000000-0000-4000-8000-000000000004', 'fe000000-0000-4000-8000-0000000000a4', 'owner');

create function pg_temp.act_as(who text) returns void language sql as $$
  select set_config('request.jwt.claims', format('{"sub": "fe000000-0000-4000-8000-0000000000%s", "role": "authenticated"}', who), true)
$$;
create function pg_temp.op(n integer) returns uuid language sql as $$ select ('fe000000-0000-4000-8000-00000000000' || n)::uuid $$;
-- What the engine loads (engine/src/store/live.ts).
create function pg_temp.working() returns text[] language sql security definer as $$
  select coalesce(array_agg(n.name order by n.name), '{}')
    from public.readable_link_name n join public.readable_link l on l.operator_id = n.operator_id
   where l.enabled and n.state = 'approved' and n.operator_id::text like 'fe000000-%'
$$;
grant execute on all functions in schema pg_temp to authenticated, anon;

-- -----------------------------------------------------------------------------
-- Which names
-- -----------------------------------------------------------------------------
select is(private.check_readable_link_name(name), expected, name || ': ' || expected)
  from (values
    ('hotel-sakura', 'ok'), ('hotel-sakura-kobe', 'ok'), ('kitano-gakuen', 'ok'), ('anago-hotel', 'ok'), ('hishiya', 'ok'), ('naraya', 'ok'),
    ('buspilot', 'refuse'), ('my-bus-pilot', 'refuse'), ('buspilot-support', 'refuse'), ('admin', 'refuse'), ('sign-in', 'refuse'), ('s-u-p-p-o-r-t', 'refuse'),
    ('nishitetsu', 'review'), ('hotel-nishitetsu', 'review'), ('nishitetsuhotel', 'review'), ('ana-hotel', 'review'), ('hato-bus', 'review'), ('hatobus', 'review'),
    ('kobe', 'review'), ('kobe-city', 'review'), ('kobeshi', 'review'), ('kyoto-city-bus', 'review'), ('tokyo-to', 'review'),
    ('keiobus', 'review'), ('tobubus', 'review'), ('anahotel', 'review'), ('hotel-ana', 'review'), ('jreast', 'review'),
    ('busp1lot', 'review'), ('buspi1ot', 'review'), ('supp0rt', 'review'), ('n1shitetsu', 'review'), ('hotel-55', 'ok')
  ) v(name, expected);

-- -----------------------------------------------------------------------------
-- Off by default; owners only
-- -----------------------------------------------------------------------------
select is((select count(*)::int from public.readable_link where operator_id::text like 'fe000000-%'), 0, 'off for every operator to begin with');

set local role authenticated;
select pg_temp.act_as('e1');
select throws_ok($$ select public.set_readable_links(pg_temp.op(1), true, 'hotel-sakura') $$, '42501', null, 'an editor may not switch it on');
select pg_temp.act_as('d1');
select throws_ok($$ select public.set_readable_links(pg_temp.op(1), true, 'hotel-sakura') $$, '42501', null, 'nor a driver');
select pg_temp.act_as('a2');
select throws_ok($$ select public.set_readable_links(pg_temp.op(1), true, 'hotel-sakura') $$, '42501', null, 'nor the owner of another operator');
select throws_ok($$ select public.set_readable_links('fe000000-0000-4000-8000-00000000dead', true, 'hotel-sakura') $$, '42501', null, 'an unknown operator answers the same');
select throws_ok($$ insert into public.readable_link_name (name, operator_id) values ('forged-name', pg_temp.op(2)) $$, '42501', null, 'nobody writes a name directly');
select throws_ok($$ update public.readable_link set enabled = true $$, '42501', null, 'nor the switch');
set local role anon;
select throws_ok($$ select public.set_readable_links(pg_temp.op(1), true, 'hotel-sakura') $$, '42501', null, 'anon may not call it');
set local role authenticated;

select pg_temp.act_as('a1');
select is(public.set_readable_links(pg_temp.op(1), true), 'invalid', 'switching on needs a name the first time');
select is(array(select public.set_readable_links(pg_temp.op(1), true, x) from unnest(array['ab', 'a--b', '-abc', 'abc-', 'ホテル', '12345', 'a_b_c', repeat('a', 41)]) x),
  array_fill('invalid'::text, array[8]), 'malformed names');
select is(public.set_readable_links(pg_temp.op(1), true, '  Hotel-Sakura '), 'on', 'an owner switches it on; case and spaces do not matter');
select is(pg_temp.working(), '{hotel-sakura}', 'the name works');

-- -----------------------------------------------------------------------------
-- Another operator: one answer, whatever the reason
-- -----------------------------------------------------------------------------
select pg_temp.act_as('a2');
select is(public.set_readable_links(pg_temp.op(2), true, 'hotel-sakura'), 'unavailable', 'a name another operator uses');
select is(public.set_readable_links(pg_temp.op(2), true, 'hotelsakura'), 'unavailable', 'one that reads the same');
select is(public.set_readable_links(pg_temp.op(2), true, 'buspilot-team'), 'unavailable', 'our own name: the same answer');
select is(public.set_readable_links(pg_temp.op(2), true, 'hote1-sakura'), 'waiting', 'one that looks the same waits');
select is(public.set_readable_links(pg_temp.op(2), false), 'off', 'and is given up');
select pg_temp.act_as('a4');
select is(public.set_readable_links(pg_temp.op(4), true, 'kitano-gakuen'), 'no_public_route', 'no new name without an active public route');
select is(public.set_readable_links(pg_temp.op(4), true, 'hotel-sakura'), 'no_public_route', 'and no answer about others');
select pg_temp.act_as('a2');
select is((select count(*)::int from public.readable_link where enabled), 0, 'nothing is switched on, and no row of the other operator is visible');
select is((select count(*)::int from public.readable_link_name where name <> 'hote1-sakura'), 0, 'nor its name');

-- -----------------------------------------------------------------------------
-- Rename, off and on
-- -----------------------------------------------------------------------------
select pg_temp.act_as('a1');
select is(public.set_readable_links(pg_temp.op(1), true, 'sakura-resort'), 'on', 'a new name');
select is(pg_temp.working(), '{hotel-sakura,sakura-resort}', 'links with the earlier name keep working');
select pg_temp.act_as('e1');
select is((select row(enabled, name)::text from public.readable_link), '(t,sakura-resort)', 'an editor reads the switch and the name');
select pg_temp.act_as('a2');
select is(public.set_readable_links(pg_temp.op(2), true, 'hotel-sakura'), 'unavailable', 'the earlier name stays taken');
select pg_temp.act_as('a1');
select is(public.set_readable_links(pg_temp.op(1), false), 'off', 'switched off');
select is(pg_temp.working(), '{}', 'no name works any more');
select is(public.set_readable_links(pg_temp.op(1), true), 'on', 'on again without a name takes the one before');
select is(pg_temp.working(), '{hotel-sakura,sakura-resort}', 'and all its links are back');

-- -----------------------------------------------------------------------------
-- A name that waits for the team
-- -----------------------------------------------------------------------------
select is(public.set_readable_links(pg_temp.op(1), true, 'ana-sakura'), 'waiting', 'a well-known company name waits');
select is(pg_temp.working(), '{hotel-sakura,sakura-resort}', 'it does not work yet, the earlier ones do');
reset role;
select is((select array_agg(name) from private.readable_link_waiting where operator_id = pg_temp.op(1)), '{ana-sakura}', 'the team sees it');
select private.review_readable_link_name('ana-sakura', true);
select is(pg_temp.working(), '{ana-sakura,hotel-sakura,sakura-resort}', 'approved: it works');
select private.review_readable_link_name('ana-sakura', false);
set local role authenticated;
select is(public.set_readable_links(pg_temp.op(1), true, 'ana-sakura'), 'unavailable', 'taken back by the team: not to be had again');
-- (Out of the limit of three in 30 days for this one question.)
reset role;
update public.readable_link_name set created_at = created_at - interval '40 days' where operator_id = pg_temp.op(1);
set local role authenticated;
select is(public.set_readable_links(pg_temp.op(1), true, 'anasakura'), 'unavailable', 'nor with the hyphen moved');
reset role;
update public.readable_link_name set created_at = created_at + interval '40 days' where operator_id = pg_temp.op(1);
set local role authenticated;
select pg_temp.act_as('a3');
select is(public.set_readable_links(pg_temp.op(3), true, 'kobe'), 'waiting', 'a place waits');
select is(public.set_readable_links(pg_temp.op(3), true, 'minato-hotel'), 'on', 'another name instead');
reset role;
select is((select count(*)::int from public.readable_link_name where name = 'kobe'), 0, 'a name that never worked is given back');

-- -----------------------------------------------------------------------------
-- Limits, deletion, freeing by hand
-- -----------------------------------------------------------------------------
set local role authenticated;
select pg_temp.act_as('a1');
select is(public.set_readable_links(pg_temp.op(1), true, 'fourth-name'), 'too_many', 'at most three new names in 30 days');
select is(public.set_readable_links(pg_temp.op(1), true, 'hotel-sakura'), 'on', 'going back to an own name is always possible');
reset role;
insert into private.readable_link_try (operator_id) select pg_temp.op(2) from generate_series(1, 20);
set local role authenticated;
select pg_temp.act_as('a2');
select is(public.set_readable_links(pg_temp.op(2), true, 'free-name'), 'too_many', 'twenty tries a day');
reset role;
delete from private.readable_link_try;
delete from public.operator where id = pg_temp.op(1);
select is((select operator_id from public.readable_link_name where name = 'sakura-resort'), null, 'a deleted operator''s names stay');
delete from public.operator where id = pg_temp.op(3);
insert into public.readable_link_name (name, state) values ('left-waiting', 'waiting');
select is((select name from private.readable_link_waiting where operator_id is null and name = 'left-waiting'), 'left-waiting', 'the team still sees a waiting name of a deleted operator');
set local role authenticated;
select is(public.set_readable_links(pg_temp.op(2), true, 'sakura-resort'), 'unavailable', 'and go to nobody else');
reset role;
select private.free_readable_link_name('sakura-resort');
set local role authenticated;
select is(public.set_readable_links(pg_temp.op(2), true, 'sakura-resort'), 'on', 'unless the team frees one');
reset role;

select * from finish();
rollback;
