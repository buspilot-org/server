/**
 * The change log (server#283): follows the database's changes by logical
 * replication (pgoutput, publication `buspilot_engine`), instead of re-reading
 * whole tables on timers and on every NOTIFY.
 *
 * A TEMPORARY slot per connection (postgres.js `subscribe()`): it is dropped
 * when the connection closes, so a stopped engine makes Postgres keep no WAL.
 * The price: changes made while disconnected are not delivered, so every
 * (re)connect starts with a fresh snapshot read (`onSync`). Consistent start:
 * the slot exists before the snapshot is read, so every change committed
 * after the slot was created is in the stream. Changes that arrive before the
 * snapshot is applied are buffered and applied after it, in one batch;
 * replaying row images the snapshot already holds converges to the newest
 * state, as for each key the last change in the stream is the newest one.
 * Consumers coalesce a batch per key before acting on it, so a replayed
 * older image never counts as a change of its own.
 *
 * Needs a direct connection as a role with REPLICATION: the replication
 * protocol does not pass Supabase's poolers. The URL carries its TLS mode
 * (config.ts requires sslmode=verify-full off the local machine).
 *
 * Logs never contain row contents: table names, counts and states only.
 */
import postgres from 'postgres';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';

export type RowChange =
  /** `old`: an update's old key, when the key changed (or the old row, for replica identity full). */
  | { op: 'insert' | 'update'; table: string; row: Record<string, unknown>; old?: Record<string, unknown> | null }
  | { op: 'delete'; table: string; row: Record<string, unknown> }
  | { op: 'truncate'; table: string };

/** The heartbeat table (20270201100000_engine_change_log.sql): proves the stream is alive; not passed on. */
export const HEARTBEAT_TABLE = 'replication_heartbeat';
/** Without a heartbeat for this long, the stream counts as down and the engine's fallback reloads run. */
export const HEARTBEAT_TIMEOUT_MS = 90_000;
const SYNC_RETRY_MS = 10_000;

export interface FollowerOptions {
  databaseUrl: string;
  publication: string;
  log: Logger;
  /**
   * Reads the snapshot after each (re)connect; changes are buffered meanwhile.
   * `current()` turns false once a newer sync started: apply nothing then.
   */
  onSync: (current: () => boolean) => Promise<void>;
  /** A batch of changes in commit order (one or more transactions). */
  onChanges: (changes: readonly RowChange[]) => void;
  /** The stream went down or came back (heartbeat, sync); for the fallback timers. */
  onLiveChange?: (live: boolean) => void;
  now?: () => number;
}

export class ReplicationFollower {
  readonly #o: FollowerOptions;
  readonly #sql: postgres.Sql;
  readonly #now: () => number;
  #state: 'connecting' | 'syncing' | 'streaming' | 'closed' = 'connecting';
  #buffer: RowChange[] = [];
  #pending: RowChange[] = [];
  #flush: NodeJS.Immediate | null = null;
  #syncs = 0;
  #heardAt = 0;
  /**
   * The heartbeat stopped while streaming: the engine's fallback reloads ran
   * meanwhile, so the next heartbeat starts a new sync instead of going live
   * on top of them.
   */
  #syncOnHeartbeat = false;
  #live = false;
  #firstSyncDone!: (ok: boolean) => void;
  /**
   * The first sync's outcome: true once it applied, false at its first
   * failed attempt or a close before it (it is still retried). At startup
   * the engine loads directly instead when this is false (server#324).
   */
  readonly firstSync = new Promise<boolean>((resolve) => { this.#firstSyncDone = resolve; });
  readonly metrics = { changes: 0, batches: 0, syncs: 0, syncFailures: 0, applyFailures: 0, streamErrors: 0, lastChangeAt: null as string | null };

  constructor(o: FollowerOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
    this.#sql = postgres(o.databaseUrl, {
      publications: o.publication,
      onnotice: () => undefined,
      connection: { application_name: 'buspilot-engine-change-log' },
    });
  }

  /** Streaming, and the heartbeat (or the last sync) is recent: replicated state is current. */
  get live(): boolean {
    return this.#state === 'streaming' && this.#now() - this.#heardAt < HEARTBEAT_TIMEOUT_MS;
  }

  async start(): Promise<void> {
    await this.#sql.subscribe(
      '*',
      (row, info) => { this.#onRow(row, info); },
      // Called on the first connect and after every reconnect (a new temporary slot).
      () => { void this.#sync(); },
      (err: unknown) => {
        this.metrics.streamErrors++;
        this.#o.log.warn('change log stream error', { error: errorMessage(err) });
        if (this.#state !== 'closed') this.#state = 'connecting';
        this.checkLive();
      },
    );
  }

  /** Tells onLiveChange when `live` changed (also when the heartbeat stops: call it from a timer). */
  checkLive(): void {
    const live = this.live;
    if (live === this.#live) return;
    this.#live = live;
    if (!live && this.#state === 'streaming') this.#syncOnHeartbeat = true;
    this.#o.log.info(live ? 'change log live' : 'change log down; fallback reloads run', { state: this.#state });
    this.#o.onLiveChange?.(live);
  }

  #onRow(row: postgres.Row | null, info: postgres.ReplicationEvent): void {
    const table = info.relation.table;
    let change: RowChange;
    switch (info.command) {
      case 'insert':
        change = { op: 'insert', table, row: { ...row } };
        break;
      case 'update':
        change = { op: 'update', table, row: { ...row }, old: info.old ? { ...info.old } : null };
        break;
      case 'delete':
        change = { op: 'delete', table, row: { ...row } };
        break;
      default:
        change = { op: 'truncate', table };
    }
    this.metrics.changes++;
    this.metrics.lastChangeAt = new Date(this.#now()).toISOString();
    if (table === HEARTBEAT_TABLE) {
      if (this.#state !== 'streaming') return;
      this.#heardAt = this.#now();
      if (this.#syncOnHeartbeat) {
        this.#syncOnHeartbeat = false;
        void this.#sync();
        return;
      }
      this.checkLive();
      return;
    }
    if (this.#state !== 'streaming') { this.#buffer.push(change); return; }
    this.#pending.push(change);
    // One batch per turn of the event loop: usually a transaction's rows, but
    // a large one can span batches (nothing relies on a batch being whole).
    this.#flush ??= setImmediate(() => { this.#emit(); });
  }

  #emit(): void {
    this.#flush = null;
    const batch = this.#pending;
    this.#pending = [];
    if (batch.length === 0) return;
    this.metrics.batches++;
    try {
      this.#o.onChanges(batch);
    } catch (err) {
      this.metrics.applyFailures++;
      this.#o.log.error('applying changes failed; reading the snapshot again', { error: errorMessage(err), changes: batch.length });
      void this.#sync();
    }
  }

  async #sync(): Promise<void> {
    this.#syncOnHeartbeat = false;
    const n = ++this.#syncs;
    const current = (): boolean => n === this.#syncs && this.#state !== 'closed';
    this.#state = 'syncing';
    this.checkLive();
    // Rows not applied yet committed before this snapshot is read: it holds them.
    this.#pending = [];
    for (;;) {
      // Everything received so far committed before this attempt's snapshot
      // is read, so the snapshot holds it (this also bounds the buffer while
      // reads keep failing).
      this.#buffer = [];
      try {
        await this.#o.onSync(current);
        break;
      } catch (err) {
        this.metrics.syncFailures++;
        this.#firstSyncDone(false);
        this.#o.log.error('change log snapshot read failed; retrying', { error: errorMessage(err), retryInS: SYNC_RETRY_MS / 1000 });
        await new Promise((r) => setTimeout(r, SYNC_RETRY_MS).unref());
        if (!current()) return;
      }
    }
    if (!current()) return;
    this.metrics.syncs++;
    this.#firstSyncDone(true);
    const buffered = this.#buffer;
    this.#buffer = [];
    this.#state = 'streaming';
    this.#heardAt = this.#now();
    if (buffered.length > 0) {
      this.#pending = buffered;
      this.#emit();
    }
    this.checkLive();
  }

  /** Reads the snapshot again (a consumer could not apply something); a sync under way covers it. */
  resync(): void {
    if (this.#state === 'streaming') void this.#sync();
  }

  async close(): Promise<void> {
    this.#state = 'closed';
    this.#firstSyncDone(false);
    if (this.#flush) clearImmediate(this.#flush);
    await this.#sql.end({ timeout: 2 }).catch(() => undefined);
  }
}
