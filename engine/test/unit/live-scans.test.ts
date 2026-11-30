import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Directory } from '../../src/live/directory.ts';
import { ScanCounter, type SheetScanRow } from '../../src/live/scans.ts';
import type { LiveSnapshot } from '../../src/live/types.ts';
import { silentLogger } from '../../src/log.ts';

const OP = 'op-1';
// 23:59:30 JST on 9 December, 30 s before midnight.
const NOW = new Date('2026-12-09T14:59:30Z');

function dir(): Directory {
  const s: LiveSnapshot = {
    loadedAt: NOW,
    operators: [{ id: OP, slug: 'op', name: { en: 'Op' }, timezone: 'Asia/Tokyo', defaultVisibility: 'public' }],
    routes: [], stops: [], patterns: [], patternStops: [], trips: [], instances: [],
    staffRoles: [], driverVehicles: [], memberships: [], audienceRoutes: [], tripAudiences: [], subscriptions: [], followedStops: [],
    routeSlugHistory: [], stopSlugHistory: [], operatorSlugHistory: [],
    printSheets: [{ id: 'sheet00001', operatorId: OP }, { id: 'sheet00002', operatorId: OP }, { id: 'orphan0001', operatorId: 'gone' }],
  };
  return new Directory(s);
}

class FakeStore {
  saved: SheetScanRow[] = [];
  fail = false;
  addSheetScans(rows: readonly SheetScanRow[]): Promise<void> {
    if (this.fail) return Promise.reject(new Error('database down'));
    this.saved.push(...rows);
    return Promise.resolve();
  }
}

describe('sheet scan counter', () => {
  it('counts per sheet and local day of the operator (midnight JST splits the day)', async () => {
    const store = new FakeStore();
    const c = new ScanCounter({ store, log: silentLogger });
    const d = dir();
    assert.equal(c.count(d, 'sheet00001', null, NOW), true);
    assert.equal(c.count(d, 'sheet00001', null, new Date(NOW.getTime() + 60_000)), true);
    assert.equal(c.count(d, 'sheet00002', null, NOW), true);
    await c.flush();
    assert.deepEqual(store.saved, [
      { sheetId: 'sheet00001', day: '2026-12-09', scans: 1 },
      { sheetId: 'sheet00001', day: '2026-12-10', scans: 1 },
      { sheetId: 'sheet00002', day: '2026-12-09', scans: 1 },
    ]);
  });

  it('ignores unknown sheets, sheets of unknown operators and malformed IDs', () => {
    const c = new ScanCounter({ store: new FakeStore(), log: silentLogger });
    const d = dir();
    for (const src of ['nope000001', 'orphan0001', 'SHEET00001', 'short', 'x'.repeat(40), '../etc']) assert.equal(c.count(d, src, null, NOW), false, src);
    assert.equal(c.pending, 0);
  });

  it('limits a sheet to its burst, then to the sustained rate', () => {
    const c = new ScanCounter({ store: new FakeStore(), log: silentLogger, limits: { perSheet: { perSecond: 1, burst: 3 } } });
    const d = dir();
    const results = [0, 0, 0, 0].map(() => c.count(d, 'sheet00001', null, NOW));
    assert.deepEqual(results, [true, true, true, false]);
    assert.equal(c.count(d, 'sheet00001', null, new Date(NOW.getTime() + 1000)), true, 'a token refilled after a second');
  });

  it('keeps counts when saving fails and adds them to the next flush', async () => {
    const store = new FakeStore();
    const c = new ScanCounter({ store, log: silentLogger });
    const d = dir();
    c.count(d, 'sheet00001', null, NOW);
    store.fail = true;
    await assert.rejects(c.flush());
    c.count(d, 'sheet00001', null, NOW);
    store.fail = false;
    await c.flush();
    assert.deepEqual(store.saved, [{ sheetId: 'sheet00001', day: '2026-12-09', scans: 2 }]);
  });

  it('holds at most maxPending sheet-days in memory', () => {
    const c = new ScanCounter({ store: new FakeStore(), log: silentLogger, limits: { maxPending: 1 } });
    const d = dir();
    assert.equal(c.count(d, 'sheet00001', null, NOW), true);
    assert.equal(c.count(d, 'sheet00002', null, NOW), false);
    assert.equal(c.count(d, 'sheet00001', null, NOW), true, 'an existing sheet-day still counts');
  });
});
