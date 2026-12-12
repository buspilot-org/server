/**
 * Load test seed (server#210): operators, routes, buses, trips and riders
 * with memberships and stop follows, written straight into a local
 * database. Riders are anonymous users created in SQL, not through sign-in,
 * so no captcha or sign-in rate limit is involved.
 *
 *   node loadtest/seed.ts --db postgresql://postgres:postgres@127.0.0.1:55322/postgres \
 *     --vehicles 20 --riders 2000 --follows 5
 *   node loadtest/seed.ts --db … --remove
 *
 * Everything it writes is recognisable and removed again by the next run or
 * by --remove: operators with slugs `lt-op-…` (all their rows go with them)
 * and auth users with `"loadtest": true` in their app metadata (devices,
 * memberships and follows go with them). IDs are fixed (md5 of a name), so
 * the generator finds the same riders and buses again.
 *
 * The network is synthetic: each route is a ring of 12 stops, 600 m around
 * a centre in the Kobe area, driven in 11 minutes (60 s per stop including
 * 20 s at the stop), a trip every 12 minutes from about 05:00 to midnight by
 * one bus per route, every day. The routes' timetables are offset from each
 * other, so trips start all the time and every bus is on a trip within 12
 * minutes of the generator's start (the engine starts a trip only within
 * its first kilometre, inside the trip's window). Operators are on the demo plan (no plan
 * limits). Each rider is a member of one operator (all its routes) and
 * follows `--follows` different stops of it, with a fake push token so the
 * engine's alert path has work to do (run the engine with ALERTS_DRY_RUN=1).
 */
import { parseArgs } from 'node:util';
import postgres from 'postgres';
import { assertHosts, assertTargets, redact } from './guard.ts';

export const STOPS_PER_ROUTE = 12;
export const LEG_SECONDS = 60;
export const HEADWAY_SECONDS = 720;
export const TRIPS_PER_DAY = 95;
export const DWELL_SECONDS = 20;
export const RADIUS_M = 600;

export interface SeedSize {
  vehicles: number;
  riders: number;
  follows: number;
  routesPerOperator: number;
}

/** Number of operators for a size: routes (one per bus) in groups. */
export function operatorCount(s: SeedSize): number {
  return Math.ceil(s.vehicles / s.routesPerOperator);
}

/** Routes of the last operator (the others have routesPerOperator). */
export function smallestOperatorRoutes(s: SeedSize): number {
  return Math.min(s.routesPerOperator, s.vehicles - (operatorCount(s) - 1) * s.routesPerOperator);
}

export function checkSize(s: SeedSize): void {
  const whole = (n: number, min: number, max: number, what: string): void => {
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${what} must be a whole number from ${min} to ${max}`);
  };
  whole(s.vehicles, 1, 5000, '--vehicles');
  whole(s.riders, 0, 1_000_000, '--riders');
  whole(s.routesPerOperator, 1, 100, '--routes-per-operator');
  // Distinct stops of the rider's operator, also of the last one, which may
  // have fewer routes; the database allows 100 follows.
  whole(s.follows, 0, Math.min(100, smallestOperatorRoutes(s) * STOPS_PER_ROUTE), '--follows');
}

/** SQL that removes every row an earlier seed wrote. */
export const REMOVE_SQL = `
  delete from auth.users where raw_app_meta_data ->> 'loadtest' = 'true';
  delete from public.operator where slug like 'lt-op-%';
  -- Removed operators' slugs are kept so printed codes never point to a
  -- new operator; the load test reuses its own.
  delete from public.operator_slug_history where slug like 'lt-op-%';
`;

/**
 * The seed as one SQL script (numbers checked by checkSize, so they are
 * written in as literals). Runs inside one transaction.
 */
export function seedSql(s: SeedSize): string {
  checkSize(s);
  const V = s.vehicles;
  const RP = s.routesPerOperator;
  const O = operatorCount(s);
  const K = STOPS_PER_ROUTE;
  // Degrees per metre near 34.7° N.
  const dLat = 1 / 111_320;
  const dLon = 1 / (111_320 * Math.cos((34.7 * Math.PI) / 180));
  return `
${REMOVE_SQL}

create temporary table lt_route on commit drop as
select r, (r - 1) / ${RP} + 1 as o, (r - 1) % ${RP} as k from generate_series(1, ${V}) r;

insert into public.operator (id, slug, name, timezone, languages, default_visibility, plan)
select md5('lt:op:' || o)::uuid, 'lt-op-' || lpad(o::text, 4, '0'),
       jsonb_build_object('en', 'Load test operator ' || o, 'ja', '負荷試験 事業者 ' || o),
       'Asia/Tokyo', '{ja,en}', 'invited_eta', 'demo'
  from generate_series(1, ${O}) o;

insert into public.service_calendar (id, operator_id, gtfs_id, name, weekdays, start_date, end_date, skip_national_holidays)
select md5('lt:cal:' || o)::uuid, md5('lt:op:' || o)::uuid, 'every-day', 'Every day', 127,
       (now() at time zone 'Asia/Tokyo')::date - 7, (now() at time zone 'Asia/Tokyo')::date + 60, false
  from generate_series(1, ${O}) o;

insert into public.audience (id, operator_id, name)
select md5('lt:aud:' || o)::uuid, md5('lt:op:' || o)::uuid,
       jsonb_build_object('en', 'Riders', 'ja', '利用者')
  from generate_series(1, ${O}) o;

insert into public.post (operator_id, title, body, published_at)
select md5('lt:op:' || o)::uuid, '{"en": "Load test", "ja": "負荷試験"}', '{"en": "A post.", "ja": "お知らせです。"}', now()
  from generate_series(1, ${O}) o;

-- Centres: operators on a grid about 6.7 km apart, their routes 2.2 km apart.
create temporary table lt_stop on commit drop as
select lr.r, lr.o, s,
       md5('lt:stop:' || lr.r || ':' || s)::uuid as id,
       134.80 + ((lr.o - 1) % 25) * 0.08 + (lr.k % 4) * 0.024
         + ${RADIUS_M * dLon} * cos(2 * pi() * (s - 1) / ${K}) as lon,
       34.40 + ((lr.o - 1) / 25) * 0.06 + (lr.k / 4) * 0.02
         + ${RADIUS_M * dLat} * sin(2 * pi() * (s - 1) / ${K}) as lat
  from lt_route lr, generate_series(1, ${K}) s;

insert into public.route (id, operator_id, gtfs_id, slug, name, short_name, color, text_color, visibility, sort_order)
select md5('lt:route:' || r)::uuid, md5('lt:op:' || o)::uuid, 'r' || r, 'r' || r,
       jsonb_build_object('en', 'Route ' || r, 'ja', '路線 ' || r), (k + 1)::text, '1E6FD9', 'FFFFFF',
       'invited_map', k
  from lt_route;

insert into public.stop (id, operator_id, gtfs_id, slug, name, location)
select id, md5('lt:op:' || o)::uuid, 'r' || r || 's' || s, 'r' || r || 's' || s,
       jsonb_build_object('en', 'Stop ' || r || '-' || s, 'ja', '停留所 ' || r || '-' || s),
       extensions.st_setsrid(extensions.st_makepoint(lon, lat), 4326)::extensions.geography
  from lt_stop;

insert into public.shape (id, operator_id, gtfs_id, geom, source)
select md5('lt:shape:' || r)::uuid, md5('lt:op:' || o)::uuid, 'r' || r,
       extensions.st_makeline(array_agg(extensions.st_setsrid(extensions.st_makepoint(lon, lat), 4326) order by s))::extensions.geography,
       'drawn'
  from lt_stop group by r, o;

insert into public.trip_pattern (id, operator_id, route_id, shape_id, name, direction)
select md5('lt:pat:' || r)::uuid, md5('lt:op:' || o)::uuid, md5('lt:route:' || r)::uuid, md5('lt:shape:' || r)::uuid,
       'Ring', 0
  from lt_route;

insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset, dist_along_shape)
select md5('lt:op:' || o)::uuid, md5('lt:pat:' || r)::uuid, s, id,
       (s - 1) * ${LEG_SECONDS},
       (s - 1) * ${LEG_SECONDS} + case when s = ${K} then 0 else ${DWELL_SECONDS} end,
       round(sum(leg) over (partition by r order by s)::numeric, 1)
  from (
    select ls.*, coalesce(extensions.st_distance(
             extensions.st_setsrid(extensions.st_makepoint(lon, lat), 4326)::extensions.geography,
             extensions.st_setsrid(extensions.st_makepoint(lag(lon) over w, lag(lat) over w), 4326)::extensions.geography), 0) as leg
      from lt_stop ls window w as (partition by r order by s)
  ) legs;

insert into public.vehicle (id, operator_id, name, traccar_device_id, capacity, sign_in_required)
select md5('lt:veh:' || r)::uuid, md5('lt:op:' || o)::uuid, 'Bus ' || r, 'bpv-' || md5('lt:dev:' || r), 29, false
  from lt_route;

insert into public.trip (id, operator_id, gtfs_id, pattern_id, service_calendar_id, start_time, headsign, vehicle_id)
select md5('lt:trip:' || r || ':' || t)::uuid, md5('lt:op:' || o)::uuid, 'r' || r || 't' || t,
       md5('lt:pat:' || r)::uuid, md5('lt:cal:' || o)::uuid, 5 * 3600 + t * ${HEADWAY_SECONDS} + (r * 53) % ${HEADWAY_SECONDS},
       '{"en": "Ring", "ja": "循環"}', md5('lt:veh:' || r)::uuid
  from lt_route, generate_series(0, ${TRIPS_PER_DAY - 1}) t;

insert into public.audience_route (operator_id, audience_id, route_id, can_see_map)
select md5('lt:op:' || o)::uuid, md5('lt:aud:' || o)::uuid, md5('lt:route:' || r)::uuid, true
  from lt_route;

select private.create_trip_instances(
  (now() at time zone 'Asia/Tokyo')::date - 1, (now() at time zone 'Asia/Tokyo')::date + 1, o.id)
  from public.operator o where o.slug like 'lt-op-%';

-- Riders: rider d is a member of operator (d - 1) % O + 1.
create temporary table lt_rider on commit drop as
select d, md5('lt:rider:' || d)::uuid as id, (d - 1) % ${O} + 1 as o from generate_series(1, ${s.riders}) d;

insert into auth.users (instance_id, id, aud, role, is_anonymous, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
select '00000000-0000-0000-0000-000000000000', id, 'authenticated', 'authenticated', true,
       '{"loadtest": true}', '{}', now(), now()
  from lt_rider;

insert into public.device (id, platform, language, push_token)
select id, (case when d % 3 = 0 then 'ios' else 'android' end)::public.device_platform, 'ja', 'loadtest-' || md5('lt:push:' || d)
  from lt_rider;

insert into public.membership (operator_id, device_id, audience_id)
select md5('lt:op:' || o)::uuid, id, md5('lt:aud:' || o)::uuid from lt_rider;

create temporary table lt_op_stop on commit drop as
select o, id, row_number() over (partition by o order by r, s) - 1 as n, count(*) over (partition by o) as total
  from lt_stop;

insert into public.subscription (operator_id, device_id, scope, stop_id, schedule, trigger, trigger_value)
select md5('lt:op:' || lr.o)::uuid, lr.id, 'stop', st.id, 'service_days', 'minutes', 5
  from lt_rider lr
  cross join generate_series(0, ${s.follows} - 1) f
  join lt_op_stop st on st.o = lr.o and st.n = (lr.d * 7 + f) % st.total;
`;
}

interface SeedCounts { operators: number; routes: number; vehicles: number; tripInstances: number; riders: number; follows: number }

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      db: { type: 'string' },
      vehicles: { type: 'string', default: '20' },
      riders: { type: 'string', default: '2000' },
      follows: { type: 'string', default: '5' },
      'routes-per-operator': { type: 'string', default: '5' },
      'allow-host': { type: 'string', multiple: true, default: [] },
      remove: { type: 'boolean', default: false },
    },
  });
  if (values.db === undefined) throw new Error('Give the database with --db (the local stack, e.g. postgresql://postgres:postgres@127.0.0.1:55322/postgres).');
  assertTargets({ '--db': values.db }, values['allow-host']);
  const sql = postgres(values.db, { max: 1, onnotice: () => undefined, connection: { application_name: 'buspilot-loadtest-seed' } });
  // What the client will really connect to (it connects at the first query).
  assertHosts('--db', sql.options.host, values['allow-host'], values.db);
  try {
    if (values.remove) {
      await sql.begin((tx) => tx.unsafe(REMOVE_SQL));
      process.stdout.write(`Removed the load test data from ${redact(values.db)}.\n`);
      return;
    }
    const size: SeedSize = {
      vehicles: Number(values.vehicles),
      riders: Number(values.riders),
      follows: Number(values.follows),
      routesPerOperator: Number(values['routes-per-operator']),
    };
    const script = seedSql(size);
    const started = Date.now();
    await sql.begin((tx) => tx.unsafe(script));
    const [c] = await sql<SeedCounts[]>`
      select (select count(*) from public.operator where slug like 'lt-op-%')::int as operators,
             (select count(*) from public.route r join public.operator o on o.id = r.operator_id where o.slug like 'lt-op-%')::int as routes,
             (select count(*) from public.vehicle v join public.operator o on o.id = v.operator_id where o.slug like 'lt-op-%')::int as vehicles,
             (select count(*) from public.trip_instance t join public.operator o on o.id = t.operator_id where o.slug like 'lt-op-%')::int as "tripInstances",
             (select count(*) from auth.users where raw_app_meta_data ->> 'loadtest' = 'true')::int as riders,
             (select count(*) from public.subscription s join public.operator o on o.id = s.operator_id where o.slug like 'lt-op-%')::int as follows`;
    process.stdout.write(`Seeded ${redact(values.db)} in ${((Date.now() - started) / 1000).toFixed(1)} s: ${JSON.stringify(c)}\n`);
  } finally {
    await sql.end();
  }
}

if (import.meta.main) {
  main().catch((e: unknown) => {
    process.stderr.write(`${(e as Error).message}\n`);
    process.exit(1);
  });
}
