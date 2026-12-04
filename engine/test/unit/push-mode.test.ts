import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { pushMode } from '../../src/alerts/push-mode.ts';
import type { PushSender } from '../../src/alerts/types.ts';

const fcm: PushSender = { send: () => Promise.resolve({ ok: true }) };

describe('push mode (FCM and ALERTS_DRY_RUN, server#15)', () => {
  it('FCM, no dry run: alerts and other pushes are sent', () => {
    assert.deepEqual(pushMode(fcm, false), { alerts: fcm, other: fcm });
  });
  it('FCM and a dry run: nothing is sent, alerts are logged', () => {
    assert.deepEqual(pushMode(fcm, true), { alerts: 'dry_run', other: null });
  });
  it('no FCM and a dry run: alerts are logged', () => {
    assert.deepEqual(pushMode(null, true), { alerts: 'dry_run', other: null });
  });
  it('no FCM, no dry run: off', () => {
    assert.deepEqual(pushMode(null, false), { alerts: 'off', other: null });
  });
});
