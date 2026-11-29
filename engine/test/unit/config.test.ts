import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defaultThresholds, loadConfig } from '../../src/config.ts';

describe('config', () => {
  const base = { DATABASE_URL: 'postgres://x', TRACCAR_FORWARD_SECRET: 'x'.repeat(32) };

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

  it('requires a long, URL-safe secret and a database URL', () => {
    assert.throws(() => loadConfig({ ...base, DATABASE_URL: '' }), /DATABASE_URL/);
    assert.throws(() => loadConfig({ ...base, TRACCAR_FORWARD_SECRET: 'short' }), /at least 32/);
    assert.throws(() => loadConfig({ ...base, TRACCAR_FORWARD_SECRET: 'x'.repeat(31) + '/' }), /letters, digits/);
    assert.throws(() => loadConfig({ ...base, PORT: 'abc' }), /PORT/);
    assert.throws(() => loadConfig({ ...base, ALERT_DELAY_MINUTES: ' ' }), /ALERT_DELAY_MINUTES/);
    assert.equal(loadConfig({ ...base, ALERT_DELAY_MINUTES: '' }).alerts.delayThresholdS, 600, 'blank: default');
    assert.equal(loadConfig({ ...base, ALERT_DELAY_MINUTES: '0' }).alerts.delayThresholdS, 0);
    assert.equal(loadConfig(base).push, null, 'no service account: alerts off');
  });

  it('the Traccar secret is optional (deprecated route off); OsmAnd limits are configurable', () => {
    const c = loadConfig({ DATABASE_URL: 'postgres://x' });
    assert.equal(c.traccarSecret, null);
    assert.equal(c.positions.perDevice.perSecond, 5);
    assert.equal(c.positions.maxPastFixS, 48 * 3600);
    const d = loadConfig({ ...base, POSITIONS_RATE_PER_DEVICE: '2', POSITIONS_BURST_PER_IP: '50', POSITIONS_MAX_AGE_HOURS: '24' });
    assert.equal(d.positions.perDevice.perSecond, 2);
    assert.equal(d.positions.perIp.burst, 50);
    assert.equal(d.positions.maxPastFixS, 24 * 3600);
    assert.throws(() => loadConfig({ ...base, POSITIONS_RATE_PER_IP: '0' }), /POSITIONS_RATE_PER_IP/);
  });
});
