import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { tripStart } from '../../tools/crew-demo.ts';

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
