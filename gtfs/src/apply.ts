/**
 * Applies an ImportModel to the schedule tables of the feed's read-only
 * operator, in one transaction (server#46).
 *
 * Rows are matched by their GTFS id (routes, stops, shapes, calendars, trips)
 * and patterns by their import_key, so whatever stays the same keeps its row
 * and id: a rider's stop follow survives a timetable change as long as the
 * feed keeps the stop_id (server#73), a trip follow as long as it keeps the
 * trip_id. Rows the new file no longer has are deleted; the existing follow
 * triggers then end the affected follows and tell the riders.
 *
 * Brake: if the new file would delete more than 30 % of the operator's stops
 * or routes, nothing changes and the feed is held for a person to look at (a
 * broken upload must not end hundreds of follows). `force` applies it anyway.
 * Trips are not braked on: many GTFS-JP tools give every trip a new trip_id
 * in each version, so an ordinary timetable change replaces most of them.
 *
 * Running trips are never cut: a trip, pattern, route, stop, calendar or
 * shape that a running (active) trip instance still uses is kept until the
 * next run. Planned instances of changed trips go with their old pattern and
 * are created again from the new timetable (none for imported operators
 * after server#93).
 */
import { createHash } from 'node:crypto';
import type postgres from 'postgres';
import { cutText, limits } from './limits.ts';
import type { ImportModel } from './model.ts';
import type { Texts } from './translations.ts';

export const brakeShare = 0.3;
/** Every imported operator's time zone (GTFS-JP feeds are all in Japan). */
export const IMPORT_TIMEZONE = 'Asia/Tokyo';
/** The brake only applies to operators with at least this many stops or trips. */
const brakeMinimum = 10;

export interface FeedInfo {
  sourceId: string;
  organizationId: string;
  feedId: string;
  feedName: string | null;
  operatorId: string | null;
}

export interface ApplyResult {
  status: 'applied' | 'held';
  operatorId: string | null;
  counts: { stops: number; routes: number; trips: number; patterns: number };
  deleted: { stops: number; routes: number; trips: number; patterns: number };
  reason?: string;
}

class Held extends Error {}

function slugPart(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** gtfs-<org>-<feed>, at most 63 characters, valid for operator.slug. */
export function operatorSlug(organizationId: string, feedId: string, salt = ''): string {
  const base = `gtfs-${slugPart(organizationId)}-${slugPart(feedId)}`.replace(/-+/g, '-').replace(/-$/, '');
  const hash = createHash('sha256').update(`${organizationId}/${feedId}${salt}`).digest('hex').slice(0, 6);
  if (salt === '' && base.length <= 63) return base;
  return `${base.slice(0, 56).replace(/-+$/, '')}-${hash}`;
}

function lineString(points: [number, number][]): string {
  return `SRID=4326;LINESTRING(${points.map(([lon, lat]) => `${String(lon)} ${String(lat)}`).join(',')})`;
}

/** The imported operator's name: the feed's one agency, else the repository's feed name. */
export function operatorName(model: Pick<ImportModel, 'agencyName'>, feed: Pick<FeedInfo, 'feedName' | 'organizationId' | 'feedId'>): Texts {
  // The fallback comes from the repository's listing, not the feed: cut quietly to the name limit.
  return model.agencyName ?? { ja: cutText(feed.feedName ?? `${feed.organizationId}/${feed.feedId}`, limits.name) };
}

// The rows are plain JSON already (strings, numbers, null, objects of strings).
const json = (sql: Pick<postgres.Sql, 'json'>, v: unknown) => sql.json(v as postgres.JSONValue);

export interface ApplyOptions {
  force?: boolean;
  /**
   * Runs in the same transaction once the rows are written (not when held):
   * the importer marks the version active there, so the rows and the version
   * the engine checks (server#104) always change together.
   */
  onApplied?: (tx: postgres.TransactionSql, result: ApplyResult) => Promise<void>;
}

export async function applyModel(sql: postgres.Sql, feed: FeedInfo, model: ImportModel, options: ApplyOptions = {}): Promise<ApplyResult> {
  const counts = { stops: model.stops.length, routes: model.routes.length, trips: model.trips.length, patterns: model.patterns.length };
  try {
    return await sql.begin(async (tx) => {
      // Read the operator again under the lock: another run may have created it.
      const [locked] = await tx<{ operator_id: string | null }[]>`
        select operator_id from public.gtfs_source where id = ${feed.sourceId} for update`;
      let op = locked?.operator_id ?? null;
      const name = operatorName(model, feed);
      if (op === null) {
        let slug = operatorSlug(feed.organizationId, feed.feedId);
        for (let salt = 1; ; salt++) {
          const [taken] = await tx<{ n: number }[]>`
            select ((select count(*) from public.operator where slug = ${slug})
                  + (select count(*) from public.operator_slug_history where slug = ${slug}))::int as n`;
          if ((taken?.n ?? 0) === 0) break;
          if (salt > 20) throw new Error(`no free operator slug for ${feed.organizationId}/${feed.feedId}`);
          slug = operatorSlug(feed.organizationId, feed.feedId, `-${String(salt)}`);
        }
        const [row] = await tx<{ id: string }[]>`
          insert into public.operator (slug, name, timezone, languages, default_visibility, source, plan)
          values (${slug}, ${json(tx, name)}, ${IMPORT_TIMEZONE}, '{ja,en}', 'public', 'import', 'import')
          returning id`;
        if (!row) throw new Error('operator insert returned no row');
        op = row.id;
        await tx`update public.gtfs_source set operator_id = ${op} where id = ${feed.sourceId}`;
      } else {
        // Never write into an operator that is no longer an import (e.g. claimed by its real operator).
        const [o] = await tx<{ source: string }[]>`select source from public.operator where id = ${op} for update`;
        if (o?.source !== 'import') throw new Error(`operator of ${feed.organizationId}/${feed.feedId} is not an imported operator any more`);
        await tx`update public.operator set name = ${json(tx, name)} where id = ${op} and name is distinct from ${json(tx, name)}`;
      }

      const stopIds = model.stops.map((s) => s.gtfsId);
      const tripIds = model.trips.map((t) => t.gtfsId);
      const routeIds = model.routes.map((r) => r.gtfsId);
      const keys = model.patterns.map((p) => p.key);
      const [old] = await tx<{ stops: number; routes: number; del_stops: number; del_routes: number }[]>`
        select
          (select count(*)::int from public.stop where operator_id = ${op}) as stops,
          (select count(*)::int from public.route where operator_id = ${op}) as routes,
          (select count(*)::int from public.stop where operator_id = ${op} and not (gtfs_id = any(${stopIds}::text[]))) as del_stops,
          (select count(*)::int from public.route where operator_id = ${op} and not (gtfs_id = any(${routeIds}::text[]))) as del_routes`;
      if (!options.force && old) {
        if (old.stops >= brakeMinimum && old.del_stops / old.stops > brakeShare) throw new Held(`would delete ${String(old.del_stops)} of ${String(old.stops)} stops`);
        if (old.routes >= brakeMinimum && old.del_routes / old.routes > brakeShare) throw new Held(`would delete ${String(old.del_routes)} of ${String(old.routes)} routes`);
      }

      await tx`
        insert into public.stop (operator_id, gtfs_id, name, location, platform_code)
        select ${op}, x.gtfs_id, x.name,
               extensions.st_setsrid(extensions.st_makepoint(x.lon, x.lat), 4326)::extensions.geography, x.platform_code
          from json_to_recordset(${json(tx, model.stops.map((s) => ({ gtfs_id: s.gtfsId, name: s.name, lat: s.lat, lon: s.lon, platform_code: s.platformCode })))}::json)
            as x(gtfs_id text, name jsonb, lat float8, lon float8, platform_code text)
        on conflict (operator_id, gtfs_id) do update
          set name = excluded.name, location = excluded.location, platform_code = excluded.platform_code
          where (stop.name, stop.platform_code, stop.location::text) is distinct from (excluded.name, excluded.platform_code, excluded.location::text)`;

      await tx`
        insert into public.shape (operator_id, gtfs_id, geom, source)
        select ${op}, x.gtfs_id, extensions.st_geogfromtext(x.wkt), 'import'
          from json_to_recordset(${json(tx, model.shapes.map((s) => ({ gtfs_id: s.gtfsId, wkt: lineString(s.points) })))}::json)
            as x(gtfs_id text, wkt text)
        on conflict (operator_id, gtfs_id) do update set geom = excluded.geom
          where shape.geom::text is distinct from excluded.geom::text`;

      await tx`
        insert into public.route (operator_id, gtfs_id, name, short_name, color, text_color, route_type, active)
        select ${op}, x.gtfs_id, x.name, x.short_name, x.color, x.text_color, x.route_type, true
          from json_to_recordset(${json(tx, model.routes.map((r) => ({ gtfs_id: r.gtfsId, name: r.name, short_name: r.shortName, color: r.color, text_color: r.textColor, route_type: r.routeType })))}::json)
            as x(gtfs_id text, name jsonb, short_name text, color text, text_color text, route_type smallint)
        on conflict (operator_id, gtfs_id) do update
          set name = excluded.name, short_name = excluded.short_name, color = excluded.color,
              text_color = excluded.text_color, route_type = excluded.route_type, active = true
          where (route.name, route.short_name, route.color, route.text_color, route.route_type, route.active)
            is distinct from (excluded.name, excluded.short_name, excluded.color, excluded.text_color, excluded.route_type, true)`;

      await tx`
        insert into public.service_calendar (operator_id, gtfs_id, name, weekdays, start_date, end_date, skip_national_holidays)
        select ${op}, x.gtfs_id, x.name, x.weekdays, x.start_date, x.end_date, false
          from json_to_recordset(${json(tx, model.calendars.map((c) => ({ gtfs_id: c.gtfsId, name: c.name, weekdays: c.weekdays, start_date: c.startDate, end_date: c.endDate })))}::json)
            as x(gtfs_id text, name text, weekdays smallint, start_date date, end_date date)
        on conflict (operator_id, gtfs_id) do update
          set weekdays = excluded.weekdays, start_date = excluded.start_date, end_date = excluded.end_date, skip_national_holidays = false
          where (service_calendar.weekdays, service_calendar.start_date, service_calendar.end_date, service_calendar.skip_national_holidays)
            is distinct from (excluded.weekdays, excluded.start_date, excluded.end_date, false)`;
      // Exceptions have no ids of their own and nothing refers to them: replaced.
      await tx`delete from public.calendar_exception where operator_id = ${op}`;
      await tx`
        insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type)
        select ${op}, c.id, x.start_date, x.end_date, x.type::public.calendar_exception_type
          from json_to_recordset(${json(tx, model.exceptions.map((e) => ({ calendar: e.calendarGtfsId, start_date: e.startDate, end_date: e.endDate, type: e.type })))}::json)
            as x(calendar text, start_date date, end_date date, type text)
          join public.service_calendar c on c.operator_id = ${op} and c.gtfs_id = x.calendar`;

      // Patterns: a key that exists keeps its row (same route, shape, stops, times).
      const inserted = await tx<{ import_key: string }[]>`
        insert into public.trip_pattern (operator_id, route_id, shape_id, name, direction, import_key)
        select ${op}, r.id, sh.id, x.name, x.direction, x.key
          from json_to_recordset(${json(tx, model.patterns.map((p) => ({ key: p.key, route: p.routeGtfsId, shape: p.shapeGtfsId, name: p.name, direction: p.direction })))}::json)
            as x(key text, route text, shape text, name text, direction smallint)
          join public.route r on r.operator_id = ${op} and r.gtfs_id = x.route
          left join public.shape sh on sh.operator_id = ${op} and sh.gtfs_id = x.shape
        on conflict (operator_id, import_key) do update set name = excluded.name
          where trip_pattern.name is distinct from excluded.name
        returning import_key, (xmax = 0) as is_new`;
      const fresh = new Set(inserted.filter((r) => (r as unknown as { is_new: boolean }).is_new).map((r) => r.import_key));
      const newStops = model.patterns.filter((p) => fresh.has(p.key))
        .flatMap((p) => p.stops.map((s) => ({ key: p.key, seq: s.stopSequence, stop: s.stopGtfsId, arr: s.arrival, dep: s.departure })));
      await tx`
        insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
        select ${op}, p.id, x.seq, s.id, x.arr, x.dep
          from json_to_recordset(${json(tx, newStops)}::json) as x(key text, seq integer, stop text, arr integer, dep integer)
          join public.trip_pattern p on p.operator_id = ${op} and p.import_key = x.key
          join public.stop s on s.operator_id = ${op} and s.gtfs_id = x.stop`;

      await tx`
        insert into public.trip (operator_id, gtfs_id, pattern_id, service_calendar_id, start_time, headsign)
        select ${op}, x.gtfs_id, p.id, c.id, x.start_time, x.headsign
          from json_to_recordset(${json(tx, model.trips.map((t) => ({ gtfs_id: t.gtfsId, key: t.patternKey, calendar: t.calendarGtfsId, start_time: t.startTime, headsign: t.headsign })))}::json)
            as x(gtfs_id text, key text, calendar text, start_time integer, headsign jsonb)
          join public.trip_pattern p on p.operator_id = ${op} and p.import_key = x.key
          join public.service_calendar c on c.operator_id = ${op} and c.gtfs_id = x.calendar
        on conflict (operator_id, gtfs_id) do update
          set pattern_id = excluded.pattern_id, service_calendar_id = excluded.service_calendar_id,
              start_time = excluded.start_time, headsign = excluded.headsign
          where (trip.pattern_id, trip.service_calendar_id, trip.start_time, trip.headsign)
            is distinct from (excluded.pattern_id, excluded.service_calendar_id, excluded.start_time, excluded.headsign)`;

      // What the new file no longer has. Trips first (they hold patterns and
      // calendars), stops last (patterns hold them). Whatever a running trip
      // or a kept row still uses stays until the next run.
      // Planned (never started) instances of trips that moved to another
      // pattern are created again below, from the new one.
      await tx`
        delete from public.trip_instance ti using public.trip t
         where t.id = ti.trip_id and ti.operator_id = ${op} and ti.status = 'planned' and ti.started_at is null
           and ti.pattern_id is distinct from t.pattern_id`;
      const running = tx`select 1 from public.trip_instance ti where ti.operator_id = ${op} and ti.status = 'active'`;
      const delTrips = await tx`
        delete from public.trip t where t.operator_id = ${op} and not (t.gtfs_id = any(${tripIds}::text[]))
          and not exists (${running} and ti.trip_id = t.id)`;
      const delPatterns = await tx`
        delete from public.trip_pattern p where p.operator_id = ${op} and not (p.import_key = any(${keys}::text[]))
          and not exists (select 1 from public.trip t where t.pattern_id = p.id)
          and not exists (${running} and ti.pattern_id = p.id)`;
      await tx`
        delete from public.service_calendar c where c.operator_id = ${op} and not (c.gtfs_id = any(${model.calendars.map((c) => c.gtfsId)}::text[]))
          and not exists (select 1 from public.trip t where t.service_calendar_id = c.id)`;
      await tx`
        delete from public.shape sh where sh.operator_id = ${op} and not (sh.gtfs_id = any(${model.shapes.map((x) => x.gtfsId)}::text[]))
          and not exists (select 1 from public.trip_pattern p where p.shape_id = sh.id)`;
      const delRoutes = await tx`
        delete from public.route r where r.operator_id = ${op} and not (r.gtfs_id = any(${routeIds}::text[]))
          and not exists (select 1 from public.trip_pattern p where p.route_id = r.id)
          and not exists (${running} and ti.route_id = r.id)`;
      const delStops = await tx`
        delete from public.stop s where s.operator_id = ${op} and not (s.gtfs_id = any(${stopIds}::text[]))
          and not exists (select 1 from public.pattern_stop ps where ps.stop_id = s.id)`;
      await tx`set constraints all immediate`;
      // Planned instances of changed trips went with their old patterns:
      // create today's and tomorrow's again (none for imported operators
      // once server#93 is in).
      await tx`
        select private.create_trip_instances(
          (now() at time zone 'Asia/Tokyo')::date, (now() at time zone 'Asia/Tokyo')::date + 1, ${op}::uuid)`;

      const result: ApplyResult = {
        status: 'applied',
        operatorId: op,
        counts,
        deleted: { stops: delStops.count, routes: delRoutes.count, trips: delTrips.count, patterns: delPatterns.count },
      };
      await options.onApplied?.(tx, result);
      return result;
    });
  } catch (err) {
    if (err instanceof Held) {
      return { status: 'held', operatorId: feed.operatorId, counts, deleted: { stops: 0, routes: 0, trips: 0, patterns: 0 }, reason: err.message };
    }
    throw err;
  }
}
