/**
 * Imported operators' timetables in memory (server#104).
 *
 * Imported data (operator.source = 'import', written by the gtfs service)
 * changes only when the service applies a new file, at most once a day per
 * feed, while the engine reloads its schedule every minute and after every
 * change notification. Loading imported timetables on each reload would use
 * the hosted database's egress many times over. So each reload first reads
 * a version token per imported operator and loads an operator's rows only
 * when its token changed (or on the first load); the rows of an operator
 * that is gone or no longer imported are dropped. Office operators are
 * loaded on every reload as before.
 *
 * The token covers what an imported operator's cached rows depend on and
 * what can change without a new file: the active gtfs_source_version (id
 * and applied_at), the operator row, its attribution (the feed can be
 * excluded or gone without a new version), how many of its routes are
 * active (the gtfs service hides and shows a feed's routes as it leaves and
 * returns to the provider's list), and its feed key (server#171, set once,
 * for feeds imported before keys by the next daily run). A digest of all tokens comes back first:
 * while it is unchanged, the reload reads one short row.
 *
 * The gtfs service writes a file's rows and marks its version active in
 * the same transaction (gtfs/src/importer.ts), so a token never changes
 * without its rows or the other way round. Activating a version sends no
 * notification: the new rows are loaded at the next timer reload.
 */
import type postgres from 'postgres';

type Tx = postgres.TransactionSql;

/** Loads the rows of these imported operators, grouped by operator. */
export type ImportedLoader<T> = (tx: Tx, operatorIds: string[]) => Promise<Map<string, T>>;

export interface ImportedStats {
  /** Reloads that read the tokens. */
  checks: number;
  /** Operator loads (an operator loaded once per token change). */
  operatorLoads: number;
  /** Operators loaded by the last check that loaded any (for tests and logs). */
  lastLoaded: string[];
}

/**
 * Version token per imported operator, or none if `previous` is still the
 * digest of all tokens. One row (the digest) when unchanged, else one row
 * per imported operator.
 */
async function readTokens(tx: Tx, previous: string): Promise<{ digest: string; tokens: Map<string, string> | null }> {
  const rows = await tx<{ digest: string; operator_id: string | null; token: string | null }[]>`
    with t as (
      select o.id::text as operator_id,
             -- format() keeps every field in place (concat_ws would skip nulls).
             md5(format('%s|%s|%s|%s|%s',
               to_jsonb(o)::text,
               (select string_agg(v.id::text || '@' || coalesce(v.applied_at::text, '-'), ',' order by v.id)
                  from public.gtfs_source s
                  join public.gtfs_source_version v on v.source_id = s.id and v.status = 'active'
                 where s.operator_id = o.id),
               (select string_agg(to_jsonb(a)::text, ',' order by to_jsonb(a)::text)
                  from public.gtfs_attribution a where a.operator_id = o.id),
               (select count(*) from public.route r where r.operator_id = o.id and r.active),
               -- The feed key (server#171): set once, possibly after the import (backfill).
               (select string_agg(s.feed_key, ',' order by s.feed_key) from public.gtfs_source s where s.operator_id = o.id)
             )) as token
        from public.operator o
       where o.source = 'import'
    ), d as (
      select md5(coalesce(string_agg(t.operator_id || '=' || t.token, ',' order by t.operator_id), '')) as digest from t
    )
    select d.digest, t.operator_id, t.token from d left join t on d.digest <> ${previous}`;
  const digest = rows[0]?.digest ?? '';
  if (digest === previous) return { digest, tokens: null };
  const tokens = new Map<string, string>();
  for (const r of rows) if (r.operator_id !== null && r.token !== null) tokens.set(r.operator_id, r.token);
  return { digest, tokens };
}

/** Imported operators' rows of one kind (core cache or live directory), kept between reloads. */
export class ImportedRows<T> {
  readonly #load: ImportedLoader<T>;
  readonly #empty: () => T;
  #digest = '';
  #refreshing = false;
  #generation = 0;
  readonly #tokens = new Map<string, string>();
  readonly #rows = new Map<string, T>();
  readonly stats: ImportedStats = { checks: 0, operatorLoads: 0, lastLoaded: [] };

  constructor(load: ImportedLoader<T>, empty: () => T) {
    this.#load = load;
    this.#empty = empty;
  }

  /** Counts refreshes that changed anything (a token, an operator added or dropped); 0 before the first. */
  get generation(): number {
    return this.#generation;
  }

  /**
   * Reads the tokens and loads the operators whose token changed. Run it in
   * a repeatable-read transaction with the other reads of the same reload,
   * so tokens and rows are from the same moment. On failure nothing changes
   * (the next reload tries again). Callers must not overlap (Engine.reload
   * and LiveHub.reload run one at a time): two refreshes from different
   * moments could store older rows under the newer digest. An overlapping
   * call is refused.
   */
  async refresh(tx: Tx): Promise<ReadonlyMap<string, T>> {
    if (this.#refreshing) throw new Error('imported timetables: a refresh is already running');
    this.#refreshing = true;
    try {
      return await this.#refresh(tx);
    } finally {
      this.#refreshing = false;
    }
  }

  async #refresh(tx: Tx): Promise<ReadonlyMap<string, T>> {
    this.stats.checks++;
    const { digest, tokens } = await readTokens(tx, this.#digest);
    if (tokens === null) return this.#rows;
    const changed = [...tokens].filter(([id, token]) => this.#tokens.get(id) !== token).map(([id]) => id);
    const loaded = changed.length === 0 ? new Map<string, T>() : await this.#load(tx, changed);
    for (const id of changed) {
      this.#rows.set(id, loaded.get(id) ?? this.#empty());
      this.#tokens.set(id, tokens.get(id) ?? '');
    }
    for (const id of [...this.#rows.keys()]) {
      if (tokens.has(id)) continue;
      this.#rows.delete(id);
      this.#tokens.delete(id);
    }
    this.#digest = digest;
    this.#generation++;
    if (changed.length > 0) {
      this.stats.operatorLoads += changed.length;
      this.stats.lastLoaded = changed;
    }
    return this.#rows;
  }
}

/** Which operators a schedule query reads: every office operator, or these (imported) ones. */
export type OperatorScope = 'office' | readonly string[];

/**
 * The condition for `column` (a table's operator_id, e.g. 'r.operator_id').
 * Imported operators are filtered on the table's own column, so its
 * operator_id index is used.
 */
export function inScope(tx: Tx, scope: OperatorScope, column: string): postgres.Fragment {
  return scope === 'office'
    ? tx`exists (select 1 from public.operator so where so.id = ${tx(column)} and so.source = 'office')`
    : tx`${tx(column)} = any(${scope}::uuid[])`;
}

/** Groups rows by operator into `into` (created with `empty` per operator); rows without one are skipped. */
export function groupInto<T, R>(into: Map<string, T>, empty: () => T, rows: readonly R[], operatorOf: (r: R) => string | undefined, add: (t: T, r: R) => void): void {
  for (const r of rows) {
    const id = operatorOf(r);
    if (id === undefined) continue;
    let t = into.get(id);
    if (!t) into.set(id, t = empty());
    add(t, r);
  }
}
