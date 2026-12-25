/**
 * A drive that records the line of a pattern (server#488): a live trip with
 * the pattern's stops (start_route_recording). It is followed like any other
 * itinerary (itinerary.ts); only the positions kept for its track differ,
 * because the track becomes the line: every one of the moving bus, so that
 * corners are not cut, and none that would only add noise.
 */
import type { Thresholds } from '../config.ts';
import type { PositionInput } from './types.ts';

/** A less accurate position is no use for a line (m). */
const MAX_ACCURACY_M = 50;
/** A slow bus has moved, not only its GPS, when it is this far from the last position kept (m). */
const MOVED_M = 20;

/**
 * Whether a position of the drive is kept. `movedM`: from the last one kept,
 * null if there is none. `event`: the trip started or the bus reached or left a stop.
 */
export function keepForLine(p: Pick<PositionInput, 'speedKmh' | 'accuracyM'>, movedM: number | null, event: boolean, t: Thresholds): boolean {
  if (p.accuracyM !== null && p.accuracyM > MAX_ACCURACY_M) return false;
  return event || movedM === null || movedM >= MOVED_M || p.speedKmh >= t.arrivedMaxSpeedKmh;
}
