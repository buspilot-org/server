import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defaultThresholds, loadConfig } from '../../src/config.ts';

describe('config', () => {
  const base = { DATABASE_URL: 'postgres://x' };

  it('loads defaults', () => {
    const c = loadConfig(base);
    assert.equal(c.port, 8080);
    assert.deepEqual(c.thresholds, defaultThresholds);
  });

  it('trip (privacy) windows and the start-stop radius are configurable', () => {
    const c = loadConfig({ ...base, TRIP_WINDOW_BEFORE_MINUTES: '10', TRIP_WINDOW_AFTER_MINUTES: '20', AT_START_STOP_RADIUS_METERS: '100' });
    assert.equal(c.thresholds.tripWindowBeforeS, 600);
    assert.equal(c.thresholds.tripWindowAfterS, 1200);
    assert.equal(c.thresholds.atStartStopM, 100);
    assert.throws(() => loadConfig({ ...base, TRIP_WINDOW_AFTER_MINUTES: '-5' }), /TRIP_WINDOW_AFTER_MINUTES/);
    assert.equal(loadConfig({ ...base, TRIP_WINDOW_BEFORE_MINUTES: '0' }).thresholds.tripWindowBeforeS, 0, 'no window before the start');
  });

  it('rejects a database URL the parser would cut, without echoing it (server#107)', () => {
    for (const bad of [
      'postgres://postgres.ref:pa#ss@pooler.example:5432/postgres',
      'postgres://postgres.ref:pa/ss@pooler.example:5432/postgres',
      'mysql://user:secretpw@db.example/x',
      'not a url secretpw',
      'postgres://user:%E0%A4%A@db.example/x',
    ]) {
      assert.throws(() => loadConfig({ ...base, DATABASE_URL: bad }), (err: Error) => {
        assert.match(err.message, /percent-encode/);
        assert.ok(!/pa#ss|pa\/ss|secretpw|%E0/.test(err.message), 'the value is never in the error');
        return true;
      }, bad);
    }
    assert.doesNotThrow(() => loadConfig({ ...base, DATABASE_URL: 'postgres://postgres.ref:pa%23ss%40x@pooler.example:5432/postgres' }));
  });

  it('requires a database URL and valid numbers', () => {
    assert.throws(() => loadConfig({ ...base, DATABASE_URL: '' }), /DATABASE_URL/);
    assert.throws(() => loadConfig({ ...base, PORT: 'abc' }), /PORT/);
    assert.throws(() => loadConfig({ ...base, ALERT_DELAY_MINUTES: ' ' }), /ALERT_DELAY_MINUTES/);
    assert.equal(loadConfig({ ...base, ALERT_DELAY_MINUTES: '' }).alerts.delayThresholdS, 600, 'blank: default');
    assert.equal(loadConfig({ ...base, ALERT_DELAY_MINUTES: '0' }).alerts.delayThresholdS, 0);
    assert.equal(loadConfig(base).push, null, 'no service account: alerts off');
  });

  it('OsmAnd limits are configurable', () => {
    const c = loadConfig(base);
    assert.equal(c.positions.perDevice.perSecond, 5);
    assert.equal(c.positions.maxPastFixS, 48 * 3600);
    const d = loadConfig({ ...base, POSITIONS_RATE_PER_DEVICE: '2', POSITIONS_BURST_PER_IP: '50', POSITIONS_MAX_AGE_HOURS: '24' });
    assert.equal(d.positions.perDevice.perSecond, 2);
    assert.equal(d.positions.perIp.burst, 50);
    assert.equal(d.positions.maxPastFixS, 24 * 3600);
    assert.throws(() => loadConfig({ ...base, POSITIONS_RATE_PER_IP: '0' }), /POSITIONS_RATE_PER_IP/);
    // A leftover TRACCAR_FORWARD_SECRET in an old .env is ignored.
    assert.equal(loadConfig({ ...base, TRACCAR_FORWARD_SECRET: 'short' }).port, 8080);
  });
});
