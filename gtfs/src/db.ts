/**
 * gtfs_source and gtfs_source_version (migration 20261216100000_gtfs_sources).
 * The service connects with a role that bypasses RLS, like the engine.
 */
import postgres from 'postgres';
import type { RepoFeed, RepoFile } from './gtfsdatajp.ts';
import type { ModelFinding } from './model.ts';
import type { Finding, ToolResult } from './validate.ts';

export interface SourceRow {
  id: string;
  organizationId: string;
  feedId: string;
  status: string;
}

export type VersionStatus = 'received' | 'rejected' | 'duplicate' | 'staged' | 'active' | 'superseded' | 'withdrawn';

export interface KnownVersion { sha256: string | null; status: VersionStatus; storageKey: string | null }

export interface VersionWrite {
  sourceId: string;
  fileUid: string;
  rid: 'current' | 'next';
  status: VersionStatus;
  storageKey: string | null;
  sizeBytes: number;
  sha256: string | null;
  feedVersion: string | null;
  startsOn: string | null;
  endsOn: string | null;
  publishedAt: string | null;
  lastUpdatedAt: string | null;
  validation: {
    guard: Finding[];
    tools: ToolResult[];
    notes: string[];
    /** The import policy's decision (policy.ts) and the mapping's findings. */
    import?: { ok: boolean; blocking: ModelFinding[]; findings: ModelFinding[]; counts: Record<string, number> };
  };
}

export interface SourceStore {
  /** Inserts or updates a feed as the repository lists it; returns its row. */
  upsertSource(provider: string, file: RepoFile, feed: RepoFeed | undefined, excludedReason: string | null): Promise<SourceRow>;
  /** File uids we already have for a source (any status). */
  knownVersions(sourceId: string): Promise<Map<string, KnownVersion>>;
  insertVersion(v: VersionWrite): Promise<void>;
  /** Received or staged versions whose validation had a tool failure. */
  versionsToRevalidate(sourceId: string): Promise<{ id: string; fileUid: string; storageKey: string }[]>;
  /** Replaces the tool results of a version. */
  updateTools(versionId: string, tools: ToolResult[]): Promise<void>;
  /** Sources with a staged or received version (something may be due). */
  pendingSources(provider: string): Promise<{ id: string; key: string }[]>;
  /** Sources of a prefecture that are listed (neither gone nor excluded). */
  countListed(provider: string, prefId: number): Promise<number>;
  /** Marks the outcome of today's check. */
  markChecked(sourceId: string, error: string | null): Promise<void>;
  /** Sources of these prefectures that the repository no longer lists → gone. */
  markGone(provider: string, prefIds: number[], listed: { organizationId: string; feedId: string }[]): Promise<{ id: string; key: string }[]>;
  close(): Promise<void>;
}

export class PgSourceStore implements SourceStore {
  readonly sql: postgres.Sql;

  constructor(databaseUrl: string) {
    this.sql = postgres(databaseUrl, {
      max: 2,
      onnotice: () => undefined,
      connection: { application_name: 'buspilot-gtfs', TimeZone: 'UTC' },
    });
  }

  async upsertSource(provider: string, f: RepoFile, feed: RepoFeed | undefined, excludedReason: string | null): Promise<SourceRow> {
    const realtime = feed?.realtime ?? {};
    // An excluded feed stays excluded; one taken off the exclude list starts over as new.
    const rows = await this.sql<{ id: string; organization_id: string; feed_id: string; status: string }[]>`
      insert into public.gtfs_source as s (
        provider, organization_id, feed_id, pref_id, organization_name, organization_url, feed_name,
        feed_page_url, licence_id, licence_url, access, realtime, status, excluded_reason)
      values (
        ${provider}, ${f.organizationId}, ${f.feedId}, ${f.prefId}, ${f.organizationName}, ${f.organizationUrl},
        ${f.feedName}, ${f.feedPageUrl}, ${f.licenceId}, ${f.licenceUrl}, ${f.access}, ${this.sql.json(realtime)},
        ${excludedReason === null ? 'new' : 'excluded'}, ${excludedReason})
      on conflict (provider, organization_id, feed_id) do update set
        pref_id = excluded.pref_id,
        organization_name = excluded.organization_name,
        organization_url = excluded.organization_url,
        feed_name = excluded.feed_name,
        feed_page_url = excluded.feed_page_url,
        licence_id = excluded.licence_id,
        licence_url = excluded.licence_url,
        access = excluded.access,
        -- While GET /feeds fails or does not list the feed, the known addresses stay: they are in the timetable file (server#47).
        realtime = case when ${feed !== undefined} then excluded.realtime else s.realtime end,
        excluded_reason = excluded.excluded_reason,
        status = case
          when excluded.excluded_reason is not null then 'excluded'::public.gtfs_source_status
          when s.status in ('excluded', 'gone') then 'new'::public.gtfs_source_status
          else s.status end
      returning id, organization_id, feed_id, status`;
    const r = rows[0];
    if (!r) throw new Error('upsert returned no row');
    return { id: r.id, organizationId: r.organization_id, feedId: r.feed_id, status: r.status };
  }

  async knownVersions(sourceId: string): Promise<Map<string, KnownVersion>> {
    const rows = await this.sql<{ file_uid: string; sha256: string | null; status: VersionStatus; storage_key: string | null }[]>`
      select file_uid, sha256, status, storage_key from public.gtfs_source_version where source_id = ${sourceId}`;
    return new Map(rows.map((r) => [r.file_uid, { sha256: r.sha256, status: r.status, storageKey: r.storage_key }]));
  }

  async versionsToRevalidate(sourceId: string): Promise<{ id: string; fileUid: string; storageKey: string }[]> {
    const rows = await this.sql<{ id: string; file_uid: string; storage_key: string }[]>`
      select id, file_uid, storage_key from public.gtfs_source_version
      where source_id = ${sourceId} and status in ('received', 'staged') and storage_key is not null
        and validation -> 'tools' @> '[{"status": "failed"}]'::jsonb
      order by fetched_at`;
    return rows.map((r) => ({ id: r.id, fileUid: r.file_uid, storageKey: r.storage_key }));
  }

  async updateTools(versionId: string, tools: ToolResult[]): Promise<void> {
    await this.sql`
      update public.gtfs_source_version
      set validation = jsonb_set(validation, '{tools}', ${this.sql.json(JSON.parse(JSON.stringify(tools)) as postgres.JSONValue)})
      where id = ${versionId}`;
  }

  async pendingSources(provider: string): Promise<{ id: string; key: string }[]> {
    const rows = await this.sql<{ id: string; organization_id: string; feed_id: string }[]>`
      select s.id, s.organization_id, s.feed_id from public.gtfs_source s
      where s.provider = ${provider} and s.status not in ('excluded', 'gone', 'held')
        and exists (select 1 from public.gtfs_source_version v where v.source_id = s.id and v.status in ('staged', 'received'))`;
    return rows.map((r) => ({ id: r.id, key: `${r.organization_id}/${r.feed_id}` }));
  }

  async countListed(provider: string, prefId: number): Promise<number> {
    const [r] = await this.sql<{ n: number }[]>`
      select count(*)::int as n from public.gtfs_source
      where provider = ${provider} and pref_id = ${prefId} and status not in ('gone', 'excluded')`;
    return r?.n ?? 0;
  }

  async insertVersion(v: VersionWrite): Promise<void> {
    await this.sql`
      insert into public.gtfs_source_version (
        source_id, file_uid, rid, status, storage_key, size_bytes, sha256, feed_version,
        starts_on, ends_on, published_at, last_updated_at, validation)
      values (
        ${v.sourceId}, ${v.fileUid}, ${v.rid}, ${v.status}, ${v.storageKey}, ${v.sizeBytes}, ${v.sha256},
        ${v.feedVersion}, ${v.startsOn}, ${v.endsOn}, ${v.publishedAt}, ${v.lastUpdatedAt},
        ${this.sql.json(JSON.parse(JSON.stringify(v.validation)) as postgres.JSONValue)})
      on conflict (source_id, file_uid) do nothing`;
  }

  async markChecked(sourceId: string, error: string | null): Promise<void> {
    if (error === null) {
      await this.sql`
        update public.gtfs_source set last_checked_at = now(), failed_since = null, last_error = null,
          status = case when status in ('new', 'failed') then 'ok'::public.gtfs_source_status else status end
        where id = ${sourceId}`;
    } else {
      await this.sql`
        update public.gtfs_source set last_checked_at = now(), failed_since = coalesce(failed_since, now()),
          last_error = ${error.slice(0, 1000)},
          status = case when status in ('excluded', 'held') then status else 'failed'::public.gtfs_source_status end
        where id = ${sourceId}`;
    }
  }

  async markGone(provider: string, prefIds: number[], listed: { organizationId: string; feedId: string }[]): Promise<{ id: string; key: string }[]> {
    const keys = listed.map((l) => `${l.organizationId}/${l.feedId}`);
    const rows = await this.sql<{ id: string; organization_id: string; feed_id: string }[]>`
      update public.gtfs_source set status = 'gone'
      where provider = ${provider} and pref_id = any(${prefIds}::smallint[])
        and status not in ('gone', 'excluded')
        and not (organization_id || '/' || feed_id = any(${keys}::text[]))
      returning id, organization_id, feed_id`;
    return rows.map((r) => ({ id: r.id, key: `${r.organization_id}/${r.feed_id}` }));
  }

  async close(): Promise<void> {
    await this.sql.end({ timeout: 5 });
  }
}
