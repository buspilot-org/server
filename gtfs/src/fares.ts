/**
 * The one flat fare of a feed (server#111), from fare_attributes.txt and
 * fare_rules.txt: a price in yen when every ride on every imported route
 * costs the same, else none. Fares by distance or zone, and different prices
 * by route or passenger, are not imported.
 */

type Row = Record<string, string>;

export interface FareInput {
  /** fare_attributes.txt; null: missing or unreadable. */
  attributes: readonly Row[] | null;
  /** fare_rules.txt; empty: the feed has none; null: unreadable. */
  rules: readonly Row[] | null;
  /** The agency ids of agency.txt. */
  agencies: readonly string[];
  /** The imported routes, with their agency ('' when routes.txt gives none). */
  routes: readonly { id: string; agency: string }[];
}

/** Far above any bus or ferry fare: a higher price is a mistake in the feed. */
const MAX_FARE_YEN = 1_000_000;

/** A price in whole yen ("210", "210.00"), or null. */
function yen(price: string | undefined, currency: string | undefined): number | null {
  if (currency?.toUpperCase() !== 'JPY' || !/^\d{1,7}(\.0*)?$/.test(price ?? '')) return null;
  const n = Number(price);
  return n <= MAX_FARE_YEN ? n : null;
}

export function flatFare(o: FareInput): number | null {
  const { attributes, rules } = o;
  if (attributes === null || rules === null || attributes.length === 0) return null;
  let price: number | null = null;
  for (const a of attributes) {
    const p = yen(a.price, a.currency_type);
    if (p === null || !a.fare_id || (price !== null && p !== price)) return null;
    price = p;
  }
  // A rule by zone: some rides may have no fare in the feed, so the price is not one for all.
  if (rules.some((r) => r.origin_id || r.destination_id || r.contains_id)) return null;
  // Every imported route needs a fare: one without rules is for all routes (of its agency), else one that names it.
  const ruled = new Set(rules.map((r) => r.fare_id));
  const routesOf = new Set(rules.map((r) => `${r.fare_id ?? ''}\u0000${r.route_id ?? ''}`));
  const only = o.agencies.length === 1;
  const covered = o.routes.every((route) => attributes.some((a) => {
    const id = a.fare_id ?? '';
    if (!only && a.agency_id && a.agency_id !== route.agency) return false;
    return !ruled.has(id) || routesOf.has(`${id}\u0000${route.id}`) || routesOf.has(`${id}\u0000`);
  }));
  return covered && o.routes.length > 0 ? price : null;
}
