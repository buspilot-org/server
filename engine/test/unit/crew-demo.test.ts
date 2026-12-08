import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { geoFixArgs, speedSince, tripStart } from '../../tools/crew-demo.ts';

describe('crew-demo tripStart', () => {
  it('starts at the next full minute at least the lead ahead, in Tokyo time', () => {
    // 2026-12-08 14:03:20 JST
    const now = Date.parse('2026-12-08T05:03:20Z');
    assert.deepEqual(tripStart(now, 6), {
      serviceDate: '2026-12-08', startTime: 14 * 3600 + 10 * 60, startMs: Date.parse('2026-12-08T05:10:00Z'), hhmm: '1410',
    });
  });

  it('keeps an exact minute', () => {
    const now = Date.parse('2026-12-08T05:04:00Z');
    assert.equal(tripStart(now, 6).hhmm, '1410');
  });

  it('uses the Tokyo date after 0:00 JST', () => {
    // 2026-12-08 23:58 UTC = 2026-12-09 08:58 JST
    const s = tripStart(Date.parse('2026-12-08T23:58:00Z'), 6);
    assert.equal(s.serviceDate, '2026-12-09');
    assert.equal(s.hhmm, '0904');
    assert.equal(s.startTime, 9 * 3600 + 4 * 60);
  });
});

describe('crew-demo geoFixArgs', () => {
  it('sends the speed in knots, so the crew app sees a moving bus', () => {
    assert.deepEqual(geoFixArgs({ lon: 135.2038341, lat: 34.6878574 }, 10), ['emu', 'geo', 'fix', '135.203834', '34.687857', '10', '8', '19.4']);
  });

  it('sends 0 while the bus stands', () => {
    assert.equal(geoFixArgs({ lon: 135.2, lat: 34.7 }, 0).at(-1), '0.0');
  });
});

describe('crew-demo speedSince', () => {
  it('is distance over time since the last fix', () => {
    assert.equal(speedSince({ t: 10, dist: 100 }, 12, 120), 10);
  });

  it('is 0 for the first fix, when standing, and when the clock went back', () => {
    assert.equal(speedSince(undefined, 5, 50), 0);
    assert.equal(speedSince({ t: 10, dist: 100 }, 12, 100), 0);
    assert.equal(speedSince({ t: 10, dist: 100 }, 9, 120), 0);
  });
});
