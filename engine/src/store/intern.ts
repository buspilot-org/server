/**
 * One copy of each repeated value per load (server#318). Every row from
 * Postgres brings its own copy of the same ids and words (a device id on
 * each of its follows, `planned` on every trip instance, the same service
 * date on a day's trips); with many rows these copies were most of the
 * Engine's memory. The pool lives as long as the load that uses it, so
 * nothing is kept for ids that are gone.
 */
export interface Interner {
  /** The pool's copy of this string (null stays null). */
  <T extends string | null>(value: T): T;
}

export function interner(): Interner {
  const pool = new Map<string, string>();
  return <T extends string | null>(value: T): T => {
    if (value === null) return value;
    const held = pool.get(value);
    if (held !== undefined) return held as T;
    pool.set(value, value);
    return value;
  };
}

/** The pool's copy of a JSON value read from Postgres (e.g. an I18nText headsign); equal values share one object, frozen. */
export function jsonInterner(): <T extends object | null>(value: T) => T {
  const pool = new Map<string, object>();
  return <T extends object | null>(value: T): T => {
    if (value === null) return value;
    const key = JSON.stringify(value);
    const held = pool.get(key);
    if (held !== undefined) return held as T;
    pool.set(key, Object.freeze(value));
    return value;
  };
}

/**
 * The pool's copy of a date: equal times share one Date (server#323). A Date
 * costs about 90 bytes, and a day's trips start and end at the same minutes;
 * the Engine never changes a Date in place.
 */
export function dateInterner(): <T extends Date | null>(value: T) => T {
  const pool = new Map<number, Date>();
  return <T extends Date | null>(value: T): T => {
    if (value === null) return value;
    const t = value.getTime();
    const held = pool.get(t);
    if (held !== undefined) return held as T;
    pool.set(t, value);
    return value;
  };
}

/** Shared by every row without route ids (most follows): never changed. */
export const NO_IDS: readonly string[] = Object.freeze([])
