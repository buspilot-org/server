/**
 * Which follows apply to a trip, and at which passes (pure; server#73).
 *
 * A follow is anchored on a stop. For each trip instance, the follows of the
 * stops it serves are matched by scope and schedule:
 * - `stop`, `routes`: the trip's route is one the follow may alert for
 *   (`routeIds`: access already checked). Scheduled trips and live trips
 *   with a route alike.
 * - `trip`: the instance runs that trip.
 * - `live_trip`: the instance is that live trip; only its planned stop.
 * - `audience`: the instance is a live trip of the audience (server#122),
 *   at any planned stop at the followed stop.
 * A trip serving the stop twice (a loop) gives one target per pass, so the
 * rider is alerted at each pass (exactly once per pass: the alert key holds
 * the stop sequence).
 */
import { tripStops } from '../core/cache.ts';
import type { TripInstance } from '../core/types.ts';
import type { Subscription } from './types.ts';

/** One pass of a trip at a followed stop. */
export interface Target {
  sub: Subscription;
  sequence: number;
}

/** Weekday bit of a service date (bit 0 = Monday … bit 6 = Sunday). */
export function weekdayBit(serviceDate: string): number {
  const day = new Date(`${serviceDate}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return 1 << ((day + 6) % 7);
}

/** The follow is active on this service date. */
export function onSchedule(sub: Subscription, serviceDate: string): boolean {
  switch (sub.schedule) {
    case 'service_days': return true;
    case 'weekdays': return sub.weekdays !== null && (sub.weekdays & weekdayBit(serviceDate)) !== 0;
    case 'once': return sub.onDate === serviceDate;
  }
}

/** Scope, access and schedule: the follow applies to this trip (at its stop, wherever the trip serves it). */
export function appliesTo(sub: Subscription, inst: TripInstance): boolean {
  if (sub.operatorId !== inst.operatorId) return false;
  switch (sub.scope) {
    case 'live_trip':
      return sub.tripInstanceId === inst.id;
    case 'audience':
      return inst.kind === 'live' && sub.liveTripIds.has(inst.id) && onSchedule(sub, inst.serviceDate);
    case 'trip':
      if (inst.tripId === null || inst.tripId !== sub.tripId) return false;
      break;
    case 'stop':
    case 'routes':
      break;
  }
  return inst.routeId !== null && sub.routeIds.has(inst.routeId) && onSchedule(sub, inst.serviceDate);
}

/** Follows by stop and by live trip, as the dispatcher keeps them. */
export interface FollowIndex {
  byStop: ReadonlyMap<string, readonly Subscription[]>;
  byTripInstance: ReadonlyMap<string, readonly Subscription[]>;
}

export function indexFollows(subs: Iterable<Subscription>): FollowIndex {
  const byStop = new Map<string, Subscription[]>();
  const byTripInstance = new Map<string, Subscription[]>();
  for (const s of subs) {
    const [map, key] = s.scope === 'live_trip' ? [byTripInstance, s.tripInstanceId] : [byStop, s.stopId];
    if (key === null) continue;
    const list = map.get(key);
    if (list) list.push(s);
    else map.set(key, [s]);
  }
  return { byStop, byTripInstance };
}

/** Every pass of the trip at a stop one of the follows applies to. */
export function targetsOf(index: FollowIndex, inst: TripInstance): Target[] {
  const out: Target[] = [];
  const stops = tripStops(inst);
  for (const sub of index.byTripInstance.get(inst.id) ?? []) {
    if (sub.stopSequence !== null && stops.some((s) => s.sequence === sub.stopSequence)) out.push({ sub, sequence: sub.stopSequence });
  }
  const applies = new Map<string, boolean>();
  for (const stop of stops) {
    if (stop.stopId === undefined) continue;
    for (const sub of index.byStop.get(stop.stopId) ?? []) {
      let ok = applies.get(sub.id);
      if (ok === undefined) {
        ok = appliesTo(sub, inst);
        applies.set(sub.id, ok);
      }
      if (ok) out.push({ sub, sequence: stop.sequence });
    }
  }
  return out;
}

/** The target still applies with the follow as now loaded (`sub` fresh from the last reload). */
export function stillApplies(sub: Subscription, inst: TripInstance, sequence: number): boolean {
  if (!appliesTo(sub, inst)) return false;
  if (sub.scope === 'live_trip') return sub.stopSequence === sequence;
  return tripStops(inst).some((s) => s.sequence === sequence && s.stopId === sub.stopId);
}
