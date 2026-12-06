// An in-memory SourceStore for the check tests (gtfs-data.jp and ODPT).
import type { KnownVersion, SourceRow, SourceStore, VersionWrite } from '../src/db.ts';
import type { RepoFeed, RepoFile } from '../src/gtfsdatajp.ts';
import type { ToolResult } from '../src/validate.ts';

export class MemoryStore implements SourceStore {
  sources = new Map<string, SourceRow & { excludedReason: string | null; error: string | null; prefId: number }>();
  versions: VersionWrite[] = [];

  upsertSource(_provider: string, f: RepoFile, _feed: RepoFeed | undefined, excludedReason: string | null): Promise<SourceRow> {
    const key = `${f.organizationId}/${f.feedId}`;
    const prev = this.sources.get(key);
    const row = { id: prev?.id ?? key, organizationId: f.organizationId, feedId: f.feedId, prefId: f.prefId, status: excludedReason ? 'excluded' : (prev?.status ?? 'new'), excludedReason, error: null };
    this.sources.set(key, row);
    return Promise.resolve(row);
  }

  knownVersions(sourceId: string): Promise<Map<string, KnownVersion>> {
    return Promise.resolve(new Map(this.versions.filter((v) => v.sourceId === sourceId).map((v) => [v.fileUid, { sha256: v.sha256, status: v.status, storageKey: v.storageKey }])));
  }

  versionsToRevalidate(sourceId: string): Promise<{ id: string; fileUid: string; storageKey: string }[]> {
    return Promise.resolve(this.versions
      .filter((v) => v.sourceId === sourceId && v.status === 'received' && v.storageKey && v.validation.tools.some((t) => t.status === 'failed'))
      .map((v) => ({ id: v.fileUid, fileUid: v.fileUid, storageKey: v.storageKey ?? '' })));
  }

  updateTools(versionId: string, tools: ToolResult[]): Promise<void> {
    const v = this.versions.find((x) => x.fileUid === versionId);
    if (v) v.validation.tools = tools;
    return Promise.resolve();
  }

  pendingSources(): Promise<{ id: string; key: string }[]> {
    return Promise.resolve([...this.sources.values()]
      .filter((s) => this.versions.some((v) => v.sourceId === s.id && (v.status === 'received' || v.status === 'staged')))
      .map((s) => ({ id: s.id, key: `${s.organizationId}/${s.feedId}` })));
  }

  countListed(_provider: string, prefId: number): Promise<number> {
    return Promise.resolve([...this.sources.values()].filter((s) => s.prefId === prefId && s.status !== 'gone' && s.status !== 'excluded').length);
  }

  insertVersion(v: VersionWrite): Promise<void> {
    this.versions.push(v);
    return Promise.resolve();
  }

  markChecked(sourceId: string, error: string | null): Promise<void> {
    for (const s of this.sources.values()) if (s.id === sourceId) s.error = error;
    return Promise.resolve();
  }

  markGone(_provider: string, prefIds: number[], listed: { organizationId: string; feedId: string }[]): Promise<{ id: string; key: string }[]> {
    const keys = new Set(listed.map((l) => `${l.organizationId}/${l.feedId}`));
    const gone: { id: string; key: string }[] = [];
    for (const [k, s] of this.sources) {
      if (prefIds.includes(s.prefId) && !keys.has(k) && s.status !== 'gone' && s.status !== 'excluded') {
        s.status = 'gone';
        gone.push({ id: s.id, key: k });
      }
    }
    return Promise.resolve(gone);
  }

  close(): Promise<void> { return Promise.resolve(); }
}
