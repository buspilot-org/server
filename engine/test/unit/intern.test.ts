/** Shared values of the loads (server#318): one copy per value, blank stop states shared and frozen. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { progressFromRow } from '../../src/core/cache.ts';
import type { TripInstance } from '../../src/core/types.ts';
import type { InstanceRow } from '../../src/store/store.ts';
import { NO_IDS, dateInterner, interner, jsonInterner } from '../../src/store/intern.ts';

describe('interner', () => {
  it('gives one copy per value, keeps null, and a new pool per call', () => {
    const i = interner();
    const a = i(['plan', 'ned'].join(''));
    const b = i(['pla', 'nned'].join(''));
    assert.equal(a, 'planned');
    assert.equal(b, a);
    assert.equal(i(null), null);
    const j = jsonInterner();
    const x = j({ en: 'Loop', ja: '循環' });
    const y = j({ en: 'Loop', ja: '循環' });
    assert.equal(x, y);
    assert.ok(Object.isFrozen(x));
    assert.equal(j(null), null);
    assert.ok(Object.isFrozen(NO_IDS));
  });
});

describe('date interner (server#323)', () => {
  it('gives one Date per time, keeps null, and a new pool per call', () => {
    const d = dateInterner();
    const a = d(new Date('2027-03-01T00:05:00Z'));
    assert.equal(d(new Date('2027-03-01T00:05:00Z')), a);
    assert.notEqual(d(new Date('2027-03-01T00:06:00Z')), a);
    assert.equal(d(null), null);
    assert.notEqual(dateInterner()(new Date('2027-03-01T00:05:00Z')), a);
  });
});

describe('blank stop states', () => {
  const instance = (id: string): TripInstance => ({
    id, pattern: { stops: [{ sequence: 1 }, { sequence: 2 }] }, itinerary: null,
  }) as unknown as TripInstance;
  const row = (stopEvents: InstanceRow['stopEvents']): InstanceRow => ({
    status: 'planned', vehicleId: null, startedBy: 'schedule', startedAt: null, endedAt: null, progressM: 0, progressAt: null,
    lastConfirmedStopSequence: null, offRouteSince: null, run: 0, stopEvents,
  }) as unknown as InstanceRow;

  it('are shared between trips, frozen, and not used for stops with an event', () => {
    const a = progressFromRow(row([]), instance('a'));
    const eta = new Date('2027-03-03T00:00:00Z');
    const b = progressFromRow(row([{ sequence: 2, state: 'upcoming', eta, arrivedAt: null, departedAt: null, passedAt: null }]), instance('b'));
    assert.equal(a.stops[0], b.stops[0]);
    assert.ok(Object.isFrozen(a.stops[0]));
    assert.deepEqual(a.stops[1], { sequence: 2, state: 'upcoming', arrivedAt: null, departedAt: null, passedAt: null, eta: null });
    assert.notEqual(b.stops[1], a.stops[1]);
    assert.equal(b.stops[1]?.eta, eta);
    assert.throws(() => { (a.stops[0] as { state: string }).state = 'arrived'; });
  });
});
