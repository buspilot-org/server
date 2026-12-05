/**
 * Puts the right file of each feed into the schedule tables (versions.ts
 * decides which, apply.ts writes it), from our own copy in the bucket.
 */
import type postgres from 'postgres';
import { applyModel } from './apply.ts';
import { openFeed } from './feed.ts';
import { agencyIdsOf, deriveFeedKey } from './feedkey.ts';
import type { Logger } from './log.ts';
import { buildModel } from './model.ts';
import { decide } from './policy.ts';
import type { Storage } from './storage.ts';
import type { VersionRow } from './versions.ts';
import { planVersions, todayJst } from './versions.ts';

export interface Importer {
  /** Applies, stages or withdraws versions of a feed. offered: uids the repository offers today. */
  settle(sourceId: string, offered: Set<string> | null, options?: { force?: boolean; now?: Date }): Promise<void>;
  /** A feed is gone or excluded: its routes are hidden (follows end with a notice). */
  deactivate(sourceId: string): Promise<void>;
}

/**
 * Cut texts logged and stored in the version's validation per import, so a
 * feed with very many long names doesn't flood either; the text-cut finding
 * still counts all of them.
 */
const maxCutsReported = 100;

const json = (sql: Pick<postgres.Sql, 'json'>, v: unknown) => sql.json(JSON.parse(JSON.stringify(v)) as postgres.JSONValue);

/** The feed key sources.json sets for a feed (server#171), if any. */
export type FeedKeyMapping = (organizationId: string, feedId: string) => string | undefined;

interface SourceState {
  organization_id: string;
  feed_id: string;
  feed_name: string | null;
  operator_id: string | null;
  feed_key: string | null;
  status: string;
}

export class PgImporter implements Importer {
  private readonly sql: postgres.Sql;
  private readonly storage: Storage;
  private readonly log: Logger;
  private readonly mappedFeedKey: FeedKeyMapping;

  constructor(sql: postgres.Sql, storage: Storage, log: Logger, mappedFeedKey: FeedKeyMapping = () => undefined) {
    this.sql = sql;
    this.storage = storage;
    this.log = log;
    this.mappedFeedKey = mappedFeedKey;
  }

  async settle(sourceId: string, offered: Set<string> | null, options: { force?: boolean; now?: Date } = {}): Promise<void> {
    const sql = this.sql;
    const [source] = await sql<SourceState[]>`
      select organization_id, feed_id, feed_name, operator_id, feed_key, status from public.gtfs_source where id = ${sourceId}`;
    if (!source || source.status === 'excluded' || source.status === 'gone') return;
    const name = `${source.organization_id}/${source.feed_id}`;
    const rows = await sql<{ id: string; file_uid: string; rid: 'current' | 'next'; status: VersionRow['status']; starts_on: string | null; fetched_at: Date; storage_key: string | null }[]>`
      select id, file_uid, rid, status, starts_on::text, fetched_at, storage_key
        from public.gtfs_source_version where source_id = ${sourceId}`;
    const plan = planVersions(rows.map((r) => ({ id: r.id, fileUid: r.file_uid, rid: r.rid, status: r.status, startsOn: r.starts_on, fetchedAt: r.fetched_at })), todayJst(options.now), offered);

    if (plan.withdraw.length > 0) {
      await sql`update public.gtfs_source_version set status = 'withdrawn' where id = any(${plan.withdraw}::uuid[])`;
      this.log.info('versions withdrawn', { feed: name, count: plan.withdraw.length });
    }
    if (plan.stage) {
      await sql.begin(async (tx) => {
        await tx`update public.gtfs_source_version set status = 'withdrawn' where source_id = ${sourceId} and status = 'staged'`;
        await tx`update public.gtfs_source_version set status = 'staged' where id = ${plan.stage}`;
      });
      const staged = rows.find((r) => r.id === plan.stage);
      this.log.info('next timetable staged', { feed: name, uid: staged?.file_uid, starts_on: staged?.starts_on });
    }
    if (plan.apply) {
      await this.apply(sourceId, name, source, rows.find((r) => r.id === plan.apply), options.force ?? false);
    } else if (source.feed_key === null) {
      // A feed imported before feed keys (server#171): its key from the file in use.
      const active = rows.find((r) => r.status === 'active');
      const zip = active?.storage_key ? await this.storage.get(active.storage_key) : null;
      if (zip) {
        const key = await this.pinFeedKey(sourceId, name, source, agencyIdsOf(openFeed(zip)));
        if ('missing' in key) this.log.warn('feed has no feed key', { feed: name, reason: key.missing });
      }
    }

    // Routes of a feed that is listed again are shown again.
    if (source.operator_id) {
      await sql`update public.route set active = true where operator_id = ${source.operator_id} and not active`;
    }
  }

  private async apply(
    sourceId: string,
    name: string,
    source: SourceState,
    version: { id: string; file_uid: string; storage_key: string | null } | undefined,
    force: boolean,
  ): Promise<void> {
    if (!version?.storage_key) return;
    const sql = this.sql;
    const zip = await this.storage.get(version.storage_key);
    if (!zip) throw new Error(`our copy ${version.storage_key} is missing`);
    const feed = openFeed(zip);
    const model = buildModel(feed);
    const decision = decide(model);
    // Texts cut to the database's limits (server#134): a warning each, not an error.
    const cuts = model.cuts.slice(0, maxCutsReported);
    for (const c of cuts) this.log.warn('text cut to the database limit', { feed: name, uid: version.file_uid, file: c.file, id: c.id, field: c.field, lang: c.lang ?? undefined, length: c.length, max: c.max });
    if (model.cuts.length > cuts.length) this.log.warn('more texts cut to the database limit', { feed: name, uid: version.file_uid, more: model.cuts.length - cuts.length });
    const summary = {
      ok: decision.ok,
      blocking: decision.blocking,
      findings: model.findings,
      cuts,
      counts: { ...model.counts, trips: model.trips.length, stops: model.stops.length, routes: model.routes.length, patterns: model.patterns.length },
    };
    if (!decision.ok) {
      await sql`
        update public.gtfs_source_version
        set status = 'rejected', validation = validation || jsonb_build_object('import', ${json(sql, summary)}::jsonb)
        where id = ${version.id}`;
      this.log.warn('timetable not imported', { feed: name, uid: version.file_uid, blocking: decision.blocking.map((b) => b.code).join(',') });
      return;
    }
    // A feed needs its key before its first import: rider data will refer to
    // its rows by it (server#171). Without one it waits, like a held file.
    const key = await this.pinFeedKey(sourceId, name, source, agencyIdsOf(feed));
    if ('missing' in key) {
      if (source.operator_id === null) {
        await sql`update public.gtfs_source set status = 'held', last_error = ${`feed-key-missing: ${key.missing}`} where id = ${sourceId}`;
        this.log.warn('timetable held: no feed key', { feed: name, uid: version.file_uid, reason: key.missing });
        return;
      }
      this.log.warn('feed has no feed key', { feed: name, uid: version.file_uid, reason: key.missing });
    }
    // The version is marked active in the same transaction as its rows: the
    // engine reloads an imported operator only when its active version
    // changes (server#104), so the two must never be apart.
    const result = await applyModel(sql, {
      sourceId, organizationId: source.organization_id, feedId: source.feed_id, feedName: source.feed_name, operatorId: source.operator_id,
    }, model, {
      force,
      onApplied: async (tx, applied) => {
        await tx`update public.gtfs_source_version set status = 'superseded' where source_id = ${sourceId} and status = 'active'`;
        await tx`
          update public.gtfs_source_version
          set status = 'active', applied_at = now(),
              validation = validation || jsonb_build_object('import', ${json(tx, { ...summary, deleted: applied.deleted })}::jsonb)
          where id = ${version.id}`;
        await tx`
          update public.gtfs_source set status = 'ok', last_error = null
          where id = ${sourceId} and status in ('new', 'ok', 'held', 'failed')`;
      },
    });
    if (result.status === 'held') {
      await sql`update public.gtfs_source set status = 'held', last_error = ${result.reason ?? 'held'} where id = ${sourceId}`;
      this.log.warn('timetable held: too much would be deleted', { feed: name, uid: version.file_uid, reason: result.reason });
      return;
    }
    this.log.info('timetable imported', {
      feed: name, uid: version.file_uid, trips: result.counts.trips, stops: result.counts.stops,
      deleted_trips: result.deleted.trips, deleted_stops: result.deleted.stops,
    });
  }

  /**
   * The feed's key (server#171): the pinned one if it has one (a file that
   * would give another key is reported, the key stays), else the one derived
   * from this file's agency ids or sources.json, which is then pinned.
   */
  private async pinFeedKey(sourceId: string, name: string, source: SourceState, agencyIds: string[]): Promise<{ key: string } | { missing: string }> {
    const derived = deriveFeedKey(agencyIds, source.feed_id, this.mappedFeedKey(source.organization_id, source.feed_id));
    if (source.feed_key !== null) {
      if (derived.key !== null && derived.key !== source.feed_key) {
        this.log.warn('feed key would change: kept', { feed: name, feed_key: source.feed_key, derived: derived.key });
      }
      return { key: source.feed_key };
    }
    if (derived.key === null) return { missing: derived.reason };
    try {
      await this.sql`update public.gtfs_source set feed_key = ${derived.key} where id = ${sourceId} and feed_key is null`;
    } catch (err) {
      if ((err as { code?: string }).code === '23505') return { missing: `feed key ${derived.key} is already another feed's` };
      throw err;
    }
    source.feed_key = derived.key;
    this.log.info('feed key set', { feed: name, feed_key: derived.key, from: derived.from });
    return { key: derived.key };
  }

  async deactivate(sourceId: string): Promise<void> {
    await this.sql`
      update public.route set active = false
      where active and operator_id = (select operator_id from public.gtfs_source where id = ${sourceId})`;
  }
}
