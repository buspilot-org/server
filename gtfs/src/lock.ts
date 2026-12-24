/**
 * One import at a time, across machines (server#400). The daily run, `check`
 * and `apply` hold this lock from start to end; a second one finds it taken
 * and changes nothing.
 *
 * It is an advisory lock in the database that all runs share, held by a
 * transaction that stays open on a connection of its own:
 * - it works over a direct connection and through a pooler, in session and in
 *   transaction mode: a pooler keeps one database connection for as long as a
 *   transaction is open (a session-level lock would stay behind on whichever
 *   connection a transaction pooler happened to use);
 * - Postgres ends it with the connection, so a crashed run leaves nothing
 *   behind. If the connection never closes (the machine lost its power or its
 *   network), Postgres ends the transaction once it has heard nothing for
 *   SILENT_MS; the run asks every BEAT_MS that it still has the lock.
 * The transaction reads and writes no table and has no snapshot between two
 * questions, so it doesn't hold back vacuum.
 *
 * A run whose lock is gone (the connection broke) must stop: another one may
 * have started. So a run asks (`confirm`) before each feed and right before it
 * writes something other runs would overwrite.
 */
import postgres from 'postgres';
import type { Logger } from './log.ts';
import { errorMessage } from './log.ts';

const LOCK_NAME = 'gtfs_import';
const BEAT_MS = 30_000;
/**
 * A question without an answer for this long counts as a lost lock, so a run
 * cut off from the database stops before SILENT_MS frees the lock for others.
 * A process too busy to read the answer for this long stops too; the longest
 * work in one piece, merging all of Japan, takes seconds.
 */
const ANSWER_S = 60;
const SILENT_MS = 5 * 60_000;

export class ImportLockLost extends Error {
  constructor(why: string) {
    super(`the import lock is gone (${why}): stopped, another import may be running`);
    this.name = 'ImportLockLost';
  }
}

export interface ImportLockOptions {
  /** Tests use a name of their own, so they don't meet a real run. */
  name?: string;
  beatMs?: number;
  silentMs?: number;
}

/** What a run needs to know about its lock. */
export interface HeldLock {
  /** Asks the database; throws an ImportLockLost unless this run still has the lock. */
  confirm(): Promise<void>;
}

export class ImportLock implements HeldLock {
  readonly #sql: postgres.Sql;
  readonly #tx: postgres.ReservedSql;
  readonly #name: string;
  readonly #timer: NodeJS.Timeout;
  readonly #abort = new AbortController();
  readonly #log: Logger;

  private constructor(sql: postgres.Sql, tx: postgres.ReservedSql, name: string, beatMs: number, log: Logger) {
    this.#sql = sql;
    this.#tx = tx;
    this.#name = name;
    this.#log = log;
    this.#timer = setInterval(() => { this.confirm().catch(() => undefined); }, beatMs);
    this.#timer.unref();
  }

  /** The lock, or null if another import has it. Fails if the database can't be asked. */
  static async take(databaseUrl: string, log: Logger, options: ImportLockOptions = {}): Promise<ImportLock | null> {
    const name = options.name ?? LOCK_NAME;
    const sql = postgres(databaseUrl, {
      // One connection, never closed by the driver for its age or for being idle.
      max: 1,
      max_lifetime: null,
      idle_timeout: 0,
      query_timeout: ANSWER_S,
      // Nothing kept on the connection: a pooler gives it to others afterwards.
      prepare: false,
      fetch_types: false,
      onnotice: () => undefined,
      connection: { application_name: 'buspilot-gtfs-lock', TimeZone: 'UTC' },
    });
    try {
      const tx = await sql.reserve();
      await tx`begin`;
      await tx`select set_config('idle_in_transaction_session_timeout', ${String(options.silentMs ?? SILENT_MS)}, true)`;
      const [row] = await tx<{ taken: boolean }[]>`select pg_try_advisory_xact_lock(hashtextextended(${name}, 0)) as taken`;
      if (row?.taken) return new ImportLock(sql, tx, name, options.beatMs ?? BEAT_MS, log);
      await tx`rollback`;
      tx.release();
    } catch (err) {
      await sql.end({ timeout: 5 });
      throw err;
    }
    await sql.end({ timeout: 5 });
    return null;
  }

  /** Aborted (with an ImportLockLost) once the lock is known to be gone. */
  get signal(): AbortSignal {
    return this.#abort.signal;
  }

  async confirm(): Promise<void> {
    this.#abort.signal.throwIfAborted();
    let why = 'the database no longer has it';
    try {
      // Asks for the lock itself, not only for a sign of life.
      const [row] = await this.#tx<{ held: boolean }[]>`
        select exists (
          select 1 from pg_catalog.pg_locks
           where locktype = 'advisory' and pid = pg_backend_pid() and granted and objsubid = 1
             and ((classid::bigint << 32) | objid::bigint) = hashtextextended(${this.#name}, 0)) as held`;
      if (row?.held) return;
    } catch (err) {
      why = errorMessage(err);
    }
    if (!this.#abort.signal.aborted) {
      this.#abort.abort(new ImportLockLost(why));
      this.#log.error('import lock lost: stopping', { error: why });
    }
    this.#abort.signal.throwIfAborted();
  }

  /** Ends the transaction, and the lock with it. */
  async release(): Promise<void> {
    clearInterval(this.#timer);
    // Without the lock there is nothing to end; closing the connection ends the transaction in any case.
    if (!this.#abort.signal.aborted) await this.#tx`rollback`.catch(() => undefined);
    this.#tx.release();
    await this.#sql.end({ timeout: 5 });
  }
}
