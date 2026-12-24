/**
 * The one flat fare of a feed (server#111), from fare_attributes.txt and
 * fare_rules.txt: a price in yen when every ride on every imported route
 * costs the same, else none. Fares by distance or zone, and different prices
 * by route or passenger, are not imported.
 */

type Row = Record<string, string>;

/** Far above any bus or ferry fare: a higher price is a mistake in the feed. */
const MAX_FARE_YEN = 1_000_000;

/** A price in whole yen ("210", "210.00"), or null. */
function yen(price: string | undefined, currency: string | undefined): number | null {
  if (currency?.toUpperCase() !== 'JPY' || !/^\d{1,7}(\.0*)?$/.test(price ?? '')) return null;
  const n = Number(price);
  return n <= MAX_FARE_YEN ? n : null;
}

/**
 * Takes the rows one by one and keeps only what the answer needs: a feed with
 * fares by zone can have millions of rules, too many to hold as row objects.
 * All rows of fare_attributes.txt come before those of fare_rules.txt.
 */
export class FlatFare {
  #price: number | null = null;
  /** False once the fare can't be the same for every ride. */
  #possible = true;
  readonly #fares: { id: string; agency: string }[] = [];
  readonly #fareIds = new Set<string>();
  readonly #ruled = new Set<string>();
  readonly #routesOf = new Set<string>();

  /** Whether the rules can still matter; if not, they need no reading. */
  get possible(): boolean {
    return this.#possible && this.#fares.length > 0;
  }

  /** The price is unknown or varies, for example because a file can't be read. */
  reject(): void {
    this.#possible = false;
    this.#fares.length = 0;
    this.#fareIds.clear();
    this.#ruled.clear();
    this.#routesOf.clear();
  }

  /** A row of fare_attributes.txt. */
  addAttribute(a: Row): void {
    if (!this.#possible) return;
    const p = yen(a.price, a.currency_type);
    if (p === null || !a.fare_id || (this.#price !== null && p !== this.#price)) { this.reject(); return; }
    this.#price = p;
    this.#fares.push({ id: a.fare_id, agency: a.agency_id ?? '' });
    this.#fareIds.add(a.fare_id);
  }

  /** A row of fare_rules.txt. */
  addRule(r: Row): void {
    if (!this.#possible) return;
    const id = r.fare_id ?? '';
    // By zone: some rides may have no fare in the feed. A fare without a price: nobody knows what it costs.
    if (r.origin_id || r.destination_id || r.contains_id || !this.#fareIds.has(id)) { this.reject(); return; }
    this.#ruled.add(id);
    this.#routesOf.add(`${id}\u0000${r.route_id ?? ''}`);
  }

  /**
   * The price if every imported route has a fare: one without rules is for
   * all routes (of its agency), else one that names it. `agencies`: the ids
   * of agency.txt; `routes`: with their agency ('' when routes.txt gives none).
   */
  result(agencies: readonly string[], routes: readonly { id: string; agency: string }[]): number | null {
    if (!this.possible || routes.length === 0) return null;
    const only = agencies.length === 1;
    const covered = routes.every((route) => this.#fares.some(({ id, agency }) => {
      if (!only && agency && agency !== route.agency) return false;
      return !this.#ruled.has(id) || this.#routesOf.has(`${id}\u0000${route.id}`) || this.#routesOf.has(`${id}\u0000`);
    }));
    return covered ? this.#price : null;
  }
}
