/**
 * Whether a feed file may be imported (decided 2026-12-02: lenient).
 *
 * Blocks only what makes the timetable wrong or empty as a whole:
 * - a required file missing or unreadable, no calendar, no usable trip
 *   (ImportModel.fatal);
 * - more than a fifth of the trips or stops dropped as faulty: then the
 *   feed is broken rather than a few records. (Measured 2026-12-02: the
 *   worst importable feed loses 12 % of its trips through two stops with
 *   swapped coordinates.)
 *
 * Single faulty records are repaired or dropped by the mapping (model.ts) and
 * reported. Validator findings (gtfs-jp-kit, MobilityData) never block on
 * their own: they are stored for people to read, and errors that matter for
 * a timetable (references, times, coordinates, missing files) are exactly
 * what the mapping checks itself. So no unknown or new upstream rule code can
 * stop an import.
 */
import type { ImportModel, ModelFinding } from './model.ts';

/** Most of the trips or stops in a feed that may be dropped as faulty. */
export const maxDroppedShare = 0.2;

const stopDrops = new Set(['stop-without-id-or-name', 'stop-id-too-long', 'duplicate-stop-id', 'stop-outside-japan']);

export interface Decision {
  ok: boolean;
  blocking: ModelFinding[];
}

export function decide(model: ImportModel): Decision {
  const blocking: ModelFinding[] = [...model.fatal];
  const { tripsInFeed, stopsInFeed } = model.counts;
  const droppedTrips = tripsInFeed - model.trips.length;
  if (tripsInFeed > 0 && droppedTrips > 0 && droppedTrips / tripsInFeed > maxDroppedShare) {
    blocking.push({ code: 'too-many-trips-dropped', count: droppedTrips, sample: [`${String(droppedTrips)} of ${String(tripsInFeed)}`] });
  }
  const droppedStops = model.findings.filter((f) => stopDrops.has(f.code)).reduce((n, f) => n + f.count, 0);
  if (stopsInFeed > 0 && droppedStops / stopsInFeed > maxDroppedShare) {
    blocking.push({ code: 'too-many-stops-dropped', count: droppedStops, sample: [`${String(droppedStops)} of ${String(stopsInFeed)}`] });
  }
  return { ok: blocking.length === 0, blocking };
}
