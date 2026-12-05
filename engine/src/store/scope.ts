/**
 * Helpers for the schedule reads of Office operators. Imported operators are
 * not read from Postgres: the engine takes them from the timetable file
 * (server#173).
 */
import type postgres from 'postgres';

type Tx = postgres.TransactionSql;

/** The condition for `column` (a table's operator_id, e.g. 'r.operator_id'): an Office operator's row. */
export function office(tx: Tx, column: string): postgres.Fragment {
  return tx`exists (select 1 from public.operator so where so.id = ${tx(column)} and so.source = 'office')`;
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
