/**
 * The loads skip blank stop events (server#239): a missing row must read
 * exactly like a blank one (upcoming, no ETA, no times).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { progressFromRow } from '../../src/core/cache.ts';
import type { TripInstance } from '../../src/core/types.ts';
import type { InstanceRow } from '../../src/store/store.ts';

const START = new Date('2026-11-24T00:00:00Z');
const instance = {
  id: 'i', operatorId: 'op', serviceDate: '2026-11-24', kind: 'scheduled', tripId: 't', routeId: 'r',
  pattern: { stops: [{ sequence: 1 }, { sequence: 2 }, { sequence: 3 }] }, itinerary: null,
  title: null, visibleUntil: null, startAt: START, endAt: START, timedStart: true, timedEnd: true, notBefore: null,
} as unknown as TripInstance;

function row(stopEvents: InstanceRow['stopEvents']): InstanceRow {
  return {
    id: 'i', operatorId: 'op', serviceDate: '2026-11-24', kind: 'scheduled', tripId: 't', patternId: 'p', routeId: 'r',
    startTimeS: 0, vehicleId: null, defaultVehicleId: null, status: 'planned', startedBy: 'schedule', progressM: 0, progressAt: null,
    lastConfirmedStopSequence: null, offRouteSince: null, startedAt: null, endedAt: null, run: 0, stopEvents, title: null, visibleUntil: null,
    createdAt: START, notBefore: null, plannedStart: null, plannedStops: [],
  };
}

const blank = (sequence: number) => ({ sequence, state: 'upcoming' as const, eta: null, arrivedAt: null, departedAt: null, passedAt: null });

describe('blank stop events (server#239)', () => {
  it('progressFromRow: no rows give the same progress as blank rows', () => {
    assert.deepEqual(progressFromRow(row([]), instance), progressFromRow(row([blank(1), blank(2), blank(3)]), instance));
  });

  it('progressFromRow: only the missing rows read as blank', () => {
    const passed = { sequence: 1, state: 'passed' as const, eta: null, arrivedAt: null, departedAt: null, passedAt: START };
    assert.deepEqual(progressFromRow(row([passed]), instance), progressFromRow(row([passed, blank(2), blank(3)]), instance));
  });
});
