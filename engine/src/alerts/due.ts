/**
 * Which alerts are due for one subscription (pure; arrival-alerts.md, "Rule",
 * "Fire each alert exactly once" and "Decisions (2026-11-26)").
 *
 * Evaluated on the trip's state after each processed position, so the rules
 * hold by construction:
 * - *Passed is checked before triggers*: states are final before triggers
 *   are looked at, and a departed or passed stop never gets an approaching
 *   alert.
 * - *Hold while stale or off route*: nothing is due; the next fresh
 *   position on the route evaluates again ("held alerts are sent if still
 *   due").
 * - *Missed approaching*: a stop that is `arrived` gets "the bus is at your
 *   stop" (kind `approaching`, so it is sent only if no approaching alert
 *   went out).
 * - Each pass is evaluated on its own (`sequence`): on a loop that serves
 *   the followed stop twice, the rider is alerted at each pass (server#73).
 * - At the trip's first stop (a loop's first pass) the bus starts: the alert
 *   counts to the departure, the scheduled one or later if the bus is late
 *   (server#123, stop-lifecycle.md).
 * - "Also tell me when the bus has passed my stop" (`notify_passed`): sent
 *   when the bus has left the stop, whether it drove past (`passed`) or
 *   stopped there first (`departed`), server#26. Not at the trip's last
 *   stop: the bus ends there.
 *
 * - Stops in any order (server#120, `anyOrder`): while two or more are open,
 *   "N minutes before" goes by the ETA of the one the bus is clearly on its
 *   way to; for the others once the bus is there within N minutes whichever
 *   order it takes (`latest`; the text then names no minutes). "N stops
 *   before" counts every other open one as a stop before. The last stop of
 *   the trip is the one served last.
 *
 * Whether an alert was already sent is not decided here: the dispatcher
 * claims each one in `alert_delivery` (exactly once).
 */
import type { StopProgress, TripStatus } from '../core/types.ts';
import { isFinalStopState } from '../core/types.ts';
import { FIRST_STOP_LEAD_S } from './timetable.ts';
import type { AlertVariant, Subscription } from './types.ts';

export interface DueConfig {
  /** No position for longer than this → stale, alerts held (s). */
  staleAfterS: number;
  /** A `passed` alert is only sent this long after the bus passed (restarts, late subscriptions) (s). */
  passedMaxAgeS: number;
  /** `delayed` once the ETA at the subscribed stop is this much later than scheduled (s); 0 = off. */
  delayThresholdS: number;
}

export interface DueInput {
  sub: Subscription;
  /** The pass of the trip at the followed stop (its stop_sequence). */
  sequence: number;
  /** The trip's stop sequences in order (pattern or planned stops). */
  sequences: readonly number[];
  tripStatus: TripStatus;
  stops: readonly StopProgress[];
  etas: ReadonlyMap<number, Date>;
  /** The trip's stops in any order (sequences, a part of `sequences`); none if left out. */
  anyOrder?: readonly number[];
  /** Until when the bus is at each stop whose order is open, whichever order it takes. */
  latest?: ReadonlyMap<number, Date>;
  /** Scheduled (or planned) arrival at this pass; null: none, so no `delayed`. */
  scheduledArrival: Date | null;
  /** Scheduled (or planned) departure at this pass; used at the trip's first stop only. */
  scheduledDeparture: Date | null;
  offRoute: boolean;
  fixAt: Date;
  now: Date;
  /** An approaching (or arrived) alert for this subscription, trip and pass is claimed already. */
  approachingClaimed: boolean;
}

export interface DueAlert {
  variant: AlertVariant;
  /** ETA at the subscribed stop, if known; at the trip's first stop: when the bus leaves. */
  eta: Date | null;
  /** Delay at the subscribed stop (s), for `delayed`. */
  delayS: number | null;
  /** `passed`: when the bus left the stop. */
  leftAt?: Date;
  /** `passed`: the bus stopped there before it left (`departed`), not drove past. */
  stopped?: boolean;
}

/** This pass is the trip's first stop (a loop's first pass). */
export function isFirstStop(sequences: readonly number[], sequence: number): boolean {
  return sequences.length > 0 && sequences[0] === sequence;
}

/** This pass is the trip's last stop (a loop's last pass). */
export function isLastStop(sequences: readonly number[], sequence: number): boolean {
  return sequences.length > 0 && sequences[sequences.length - 1] === sequence;
}

/** The bus ends the trip at this stop: the last one; with stops in any order, the one it left last once all are served. */
function endsAt(input: DueInput): boolean {
  if (input.anyOrder?.includes(input.sequence) !== true) return isLastStop(input.sequences, input.sequence);
  let last: { sequence: number; at: number } | null = null;
  for (const s of input.stops) {
    if (!input.anyOrder.includes(s.sequence)) continue;
    if (!isFinalStopState(s.state)) return false;
    const at = (s.departedAt ?? s.passedAt)?.getTime() ?? 0;
    if (last === null || at >= last.at) last = { sequence: s.sequence, at };
  }
  return last?.sequence === input.sequence;
}

/** At the first stop: the later of the ETA and the scheduled departure (the bus does not leave early). */
export function departureEta(eta: Date | null, scheduledDeparture: Date | null): Date | null {
  if (eta === null || scheduledDeparture === null) return eta;
  return eta > scheduledDeparture ? eta : scheduledDeparture;
}

export function isMuted(sub: Subscription, now: Date): boolean {
  return sub.mutedUntil !== null && sub.mutedUntil > now;
}

/** At most one alert per call; the next position evaluates again. */
export function dueAlert(input: DueInput, cfg: DueConfig): DueAlert | null {
  const { sub, now } = input;
  if (isMuted(sub, now)) return null;
  if (input.offRoute || (now.getTime() - input.fixAt.getTime()) / 1000 > cfg.staleAfterS) return null;
  const stop = input.stops.find((s) => s.sequence === input.sequence);
  if (stop === undefined) return null;

  if (stop.state === 'passed' || stop.state === 'departed') {
    const stopped = stop.state === 'departed';
    if (stopped && endsAt(input)) return null;
    const at = stopped ? stop.departedAt : stop.passedAt;
    if (!sub.notifyPassed || at === null || at.getTime() < sub.createdAtMs) return null;
    if ((now.getTime() - at.getTime()) / 1000 > cfg.passedMaxAgeS) return null;
    return { variant: 'passed', eta: null, delayS: null, leftAt: at, stopped };
  }
  if (input.tripStatus !== 'active') return null;
  const first = isFirstStop(input.sequences, input.sequence);
  if (stop.state === 'arrived') {
    // A bus waiting early at the first stop: "it is here, leaves at 08:05"
    // when the rider's lead time before the departure is reached, not at once.
    const dep = first ? input.scheduledDeparture : null;
    if (dep !== null && dep.getTime() - now.getTime() > firstStopLeadS(sub) * 1000) return null;
    return { variant: 'arrived', eta: null, delayS: null };
  }

  const rawEta = input.etas.get(input.sequence) ?? null;
  const eta = first ? departureEta(rawEta, input.scheduledDeparture) : rawEta;
  const latest = input.latest?.get(input.sequence);
  // At the same place as the stop the bus is at (stops in any order): it is there.
  if (triggerReached(input, eta) || (latest !== undefined && latest <= now)) return { variant: 'approaching', eta, delayS: null };
  if (eta === null && latest !== undefined && sub.trigger === 'minutes' && triggerReached(input, latest)) return { variant: 'approaching', eta: null, delayS: null };

  const scheduled = first ? input.scheduledDeparture : input.scheduledArrival;
  if (cfg.delayThresholdS > 0 && eta !== null && scheduled !== null && !input.approachingClaimed) {
    const delayS = (eta.getTime() - scheduled.getTime()) / 1000;
    if (delayS >= cfg.delayThresholdS) return { variant: 'delayed', eta, delayS };
  }
  return null;
}

/** How long before the departure a follow of the trip's first stop is told: N minutes, or FIRST_STOP_LEAD_S for "N stops before" (none before it). */
export function firstStopLeadS(sub: Subscription): number {
  return sub.trigger === 'minutes' ? sub.triggerValue * 60 : FIRST_STOP_LEAD_S;
}

/**
 * "N minutes before": the ETA is N minutes away or less (inclusive).
 * "N stops before": the stop N places earlier in the trip is departed or
 * passed. Near the start of the trip (fewer than N stops before), the first
 * stop is the trigger (assumption; open point in arrival-alerts.md). The
 * first stop itself has no stop before it: it only gets "the bus is at your
 * stop". For one of the stops in any order, every other one still open
 * counts as a stop before it, unless the bus is clearly on its way to it.
 */
export function triggerReached(input: Pick<DueInput, 'sub' | 'sequence' | 'sequences' | 'stops' | 'now' | 'anyOrder'>, eta: Date | null): boolean {
  const { sub } = input;
  if (sub.trigger === 'minutes') {
    return eta !== null && eta.getTime() - input.now.getTime() <= sub.triggerValue * 60_000;
  }
  const idx = input.sequences.indexOf(input.sequence);
  if (idx <= 0) return false;
  if (input.anyOrder?.includes(input.sequence) === true) return stopsBeforeAnyOrder(input, input.anyOrder, eta !== null) < sub.triggerValue;
  const trigger = input.sequences[Math.max(0, idx - sub.triggerValue)];
  const state = input.stops.find((s) => s.sequence === trigger)?.state;
  return state !== undefined && isFinalStopState(state);
}

/** How many stops the bus may still serve before this one of the stops in any order (Infinity before it has left the first stop). */
function stopsBeforeAnyOrder(input: Pick<DueInput, 'sequence' | 'sequences' | 'stops'>, anyOrder: readonly number[], hasEta: boolean): number {
  let before = 0;
  let others = 0;
  let open = 0;
  for (const s of input.stops) {
    if (s.sequence === input.sequence || isFinalStopState(s.state)) continue;
    if (s.sequence === input.sequences[0]) return Infinity;
    if (!anyOrder.includes(s.sequence)) before++;
    else {
      others++;
      if (s.state !== 'arrived') open++;
    }
  }
  // With others open, only the stop the bus is clearly on its way to has an ETA.
  return open > 0 && hasEta ? before : before + others;
}
