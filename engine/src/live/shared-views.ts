/**
 * Route and trip views shared between SSE streams (server#250).
 *
 * Every open route or trip stream used to build its view and hash it on
 * each relevant change (at most once a second per stream). Streams on the
 * same route with the same view key (AccessIndex.viewKey: `plain` for
 * almost every rider on a route, server#311) get the same JSON, so it is built once here and its
 * hashes are computed once (`digest()`), and each stream's ContentDiffer
 * only compares them.
 *
 * - An entry is dropped on the change that wakes its streams (the same
 *   rule as their `relevant`: a change of everything, of the route, or of
 *   the trip), so a stream never gets a view older than the change that
 *   woke it.
 * - It is used for at most `maxAgeMs` (default one second, the streams'
 *   minimum interval): views also depend on the time (stale fixes, ETAs).
 * - Only for the directory it was built with: a new directory always comes
 *   with a change of everything, this is a second guard.
 * - Entries older than `maxAgeMs` are swept, so closed streams leave
 *   nothing behind for long.
 */
import type { Directory } from './directory.ts';
import type { Change } from './hub.ts';
import { hashOf } from './streams.ts';
import type { ViewContext, Viewer } from './views.ts';

export type SharedKind = 'route' | 'trip';

/** Hashes of a view as ContentDiffer compares them (without `generatedAt`). */
export interface ViewDigest {
  /** The whole view without `generatedAt` (trip streams). */
  readonly whole: string;
  /** The view without `generatedAt` and `trips` (route streams). */
  readonly head: string;
  /** Per trip: its id (or its hash when it has none) and its hash, in view order. */
  readonly trips: readonly (readonly [string, string])[];
}

/** A view built once and shared: treat it as read only. */
export interface SharedView {
  readonly view: object;
  digest(): ViewDigest;
}

interface Entry {
  dir: Directory;
  at: number;
  shared: SharedView | null;
}

export function digestOf(view: object): ViewDigest {
  const rest: Record<string, unknown> = { ...view };
  delete rest.generatedAt;
  const whole = hashOf(rest);
  const tripsRaw = rest.trips;
  delete rest.trips;
  const head = hashOf(rest);
  const trips: [string, string][] = [];
  if (Array.isArray(tripsRaw)) {
    for (const t of tripsRaw as { id?: unknown }[]) {
      const h = hashOf(t);
      trips.push([typeof t.id === 'string' ? t.id : h, h]);
    }
  }
  return { whole, head, trips };
}

function shareable(view: object): SharedView {
  let digest: ViewDigest | null = null;
  return { view, digest: () => (digest ??= digestOf(view)) };
}

export class SharedViews {
  readonly #maxAgeMs: number;
  readonly #entries = new Map<string, Entry>();
  /** `kind\nid` → keys of its entries, to drop them on a change. */
  readonly #byTarget = new Map<string, Set<string>>();
  #sweptAt = 0;
  metrics = { builds: 0, hits: 0 };

  /** `onChange`: the hub's; the cache listens for as long as it lives (one per engine). */
  constructor(onChange: (l: (c: Change) => void) => () => void, maxAgeMs = 1000) {
    this.#maxAgeMs = maxAgeMs;
    onChange((c) => { this.#changed(c); });
  }

  get size(): number {
    return this.#entries.size;
  }

  /**
   * The view of `kind` `id` for this viewer: shared with other viewers of
   * the same view key while fresh, else built with `build`. Null when the
   * view is null (not visible, gone). `variant`: what else `build` depends
   * on (a route view's part, server#311); views of different variants are
   * kept apart and dropped together.
   */
  get(kind: SharedKind, id: string, ctx: ViewContext, viewer: Viewer, build: () => object | null, variant = ''): SharedView | null {
    const now = ctx.now.getTime();
    this.#sweep(now);
    const target = `${kind}\n${id}`;
    const key = `${target}\n${variant}\n${ctx.dir.access.viewKey(viewer.uid, ctx.now, kind)}`;
    const e = this.#entries.get(key);
    if (e && e.dir === ctx.dir && now - e.at < this.#maxAgeMs && now >= e.at) {
      this.metrics.hits++;
      return e.shared;
    }
    const view = build();
    this.metrics.builds++;
    const shared = view === null ? null : shareable(view);
    this.#entries.set(key, { dir: ctx.dir, at: now, shared });
    let keys = this.#byTarget.get(target);
    if (!keys) this.#byTarget.set(target, keys = new Set());
    keys.add(key);
    return shared;
  }

  #changed(c: Change): void {
    if (c.all) {
      this.#entries.clear();
      this.#byTarget.clear();
      return;
    }
    for (const id of c.routeIds) this.#drop(`route\n${id}`);
    for (const id of c.tripIds) this.#drop(`trip\n${id}`);
  }

  #drop(target: string): void {
    const keys = this.#byTarget.get(target);
    if (!keys) return;
    for (const k of keys) this.#entries.delete(k);
    this.#byTarget.delete(target);
  }

  /** Drops entries too old to be used, at most once per `maxAgeMs`. */
  #sweep(now: number): void {
    if (now - this.#sweptAt < this.#maxAgeMs && now >= this.#sweptAt) return;
    this.#sweptAt = now;
    for (const [target, keys] of this.#byTarget) {
      for (const k of keys) {
        const e = this.#entries.get(k);
        if (!e || now - e.at >= this.#maxAgeMs || now < e.at) {
          this.#entries.delete(k);
          keys.delete(k);
        }
      }
      if (keys.size === 0) this.#byTarget.delete(target);
    }
  }
}
