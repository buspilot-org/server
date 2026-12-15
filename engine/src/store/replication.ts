/**
 * SPIKE (server#282): follows the database's changes by logical replication
 * (pgoutput, publication `buspilot_engine`) instead of LISTEN/NOTIFY plus
 * re-reading whole parts.
 *
 * A TEMPORARY slot per connection (postgres.js `subscribe()`): it is dropped
 * when the connection closes, so a stopped engine retains no WAL. The price:
 * changes made while disconnected are not delivered, so every (re)connect
 * starts with a fresh snapshot read (`onSync`). Consistent start: the slot
 * exists before the snapshot is read, so every change committed after the
 * slot was created is in the stream. Changes that arrive before the snapshot
 * is applied are buffered and applied after it; replaying row images that the
 * snapshot already holds converges to the newest state, as for each key the
 * last change in the stream is the newest one.
 *
 * Needs a direct (or session) connection with the REPLICATION attribute: the
 * replication protocol does not pass a transaction pooler.
 */
import postgres from 'postgres';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';

export type RowChange =
  | { op: 'insert' | 'update'; table: string; row: Record<string, unknown>; old: Record<string, unknown> | null }
  | { op: 'delete'; table: string; row: Record<string, unknown> }
  | { op: 'truncate'; table: string };

export interface FollowerOptions {
  databaseUrl: string;
  publication: string;
  log: Logger;
  /** Reads the snapshot after each (re)connect; changes are buffered meanwhile. */
  onSync: () => Promise<void>;
  /** A batch of changes in commit order (one or more transactions). */
  onChanges: (changes: readonly RowChange[]) => void;
}

/** `schema.table` → the table name the engine uses (schemas are not ambiguous among the published tables). */
function tableOf(info: { relation: { schema: string; table: string } }): string {
  return info.relation.table;
}

export class ReplicationFollower {
  readonly #o: FollowerOptions;
  readonly #sql: postgres.Sql;
  #state: 'connecting' | 'syncing' | 'streaming' | 'closed' = 'connecting';
  #buffer: RowChange[] = [];
  #pending: RowChange[] = [];
  #flush: NodeJS.Immediate | null = null;
  #syncs = 0;
  readonly metrics = { changes: 0, batches: 0, syncs: 0, syncFailures: 0, lastChangeAt: null as Date | null };

  constructor(o: FollowerOptions) {
    this.#o = o;
    this.#sql = postgres(o.databaseUrl, {
      publications: o.publication,
      onnotice: () => undefined,
      connection: { application_name: 'buspilot-engine-replication' },
    });
  }

  get streaming(): boolean {
    return this.#state === 'streaming';
  }

  async start(): Promise<void> {
    await this.#sql.subscribe(
      '*',
      (row, info) => { this.#onRow(row, info); },
      // Called on the first connect and after every reconnect (a new temporary slot).
      () => { void this.#sync(); },
      (err: unknown) => {
        this.#o.log.warn('replication stream error', { error: errorMessage(err) });
        if (this.#state !== 'closed') this.#state = 'connecting';
      },
    );
  }

  #onRow(row: postgres.Row | null, info: postgres.ReplicationEvent): void {
    const table = tableOf(info);
    let change: RowChange;
    switch (info.command) {
      case 'insert': change = { op: 'insert', table, row: { ...row }, old: null }; break;
      case 'update': change = { op: 'update', table, row: { ...row }, old: info.old ? { ...info.old } : null }; break;
      case 'delete': change = { op: 'delete', table, row: { ...row } }; break;
      default: change = { op: 'truncate', table };
    }
    this.metrics.changes++;
    this.metrics.lastChangeAt = new Date();
    if (this.#state !== 'streaming') { this.#buffer.push(change); return; }
    this.#pending.push(change);
    // One batch per turn of the event loop: a transaction's rows arrive together.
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
      this.#o.log.error('applying replicated changes failed; reading the snapshot again', { error: errorMessage(err) });
      void this.#sync();
    }
  }

  async #sync(): Promise<void> {
    const n = ++this.#syncs;
    this.#state = 'syncing';
    // Rows queued for the old state are covered by the new snapshot or arrive again after it.
    this.#pending = [];
    for (;;) {
      try {
        await this.#o.onSync();
        break;
      } catch (err) {
        this.metrics.syncFailures++;
        this.#o.log.error('replication snapshot read failed, retrying in 10 s', { error: errorMessage(err) });
        await new Promise((r) => setTimeout(r, 10_000).unref());
        if (n !== this.#syncs || this.#closed) return;
      }
    }
    if (n !== this.#syncs || this.#closed) return;
    this.metrics.syncs++;
    const buffered = this.#buffer;
    this.#buffer = [];
    this.#state = 'streaming';
    if (buffered.length > 0) {
      this.#pending = buffered;
      this.#emit();
    }
  }

  get #closed(): boolean {
    return (this.#state as string) === 'closed';
  }

  async close(): Promise<void> {
    this.#state = 'closed';
    if (this.#flush) clearImmediate(this.#flush);
    await this.#sql.end({ timeout: 2 }).catch(() => undefined);
  }
}
