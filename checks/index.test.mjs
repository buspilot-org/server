import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkGtfsDaily, run } from './index.js';

const NOW = Date.parse('2026-12-23T02:00:00Z'); // 11:00 JST
const hoursAgo = (h) => new Date(NOW - h * 3600_000).toISOString();

function env(overrides = {}) {
  const sent = [];
  return {
    sent,
    CHECK_GTFS_DAILY: 'on',
    ALERT_FROM: 'Buspilot checks <checks@example.org>',
    ALERT_TO: 'team@example.org',
    EMAIL: { send: async (m) => { sent.push(m); return { messageId: 'x' }; } },
    ...overrides,
  };
}
// A stand-in for GitHub: runs (newest first), each with its job conclusion.
const github = (runs, status = 200) => {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    if (status !== 200) return new Response('{}', { status });
    const jobs = /\/runs\/(\d+)\/jobs$/.exec(url);
    if (jobs) return Response.json({ jobs: [{ conclusion: runs[Number(jobs[1])].job }] });
    return Response.json({ workflow_runs: runs.map((r, id) => ({ id, run_started_at: r.started })) });
  };
  fn.calls = calls;
  return fn;
};
const ok = (h) => ({ started: hoursAgo(h), job: 'success' });

test('a recent successful run: no email', async () => {
  const e = env();
  const f = github([ok(7)]);
  assert.equal(await checkGtfsDaily(e, { fetchFn: f, now: NOW }), 'ok');
  assert.equal(e.sent.length, 0);
  assert.match(f.calls[0].url, /\/repos\/buspilot-org\/server\/actions\/workflows\/gtfs-daily\.yml\/runs\?branch=main&status=success&per_page=5$/);
  assert.match(f.calls[1].url, /\/repos\/buspilot-org\/server\/actions\/runs\/0\/jobs$/);
  assert.equal(f.calls[0].init.headers.authorization, undefined, 'no token unless set');
});

test('a missed day: one email that says how old the last run is', async () => {
  const e = env({ GITHUB_TOKEN: 't0ken' });
  const f = github([ok(31)]);
  assert.equal(await checkGtfsDaily(e, { fetchFn: f, now: NOW }), 'alerted');
  assert.equal(f.calls[0].init.headers.authorization, 'Bearer t0ken');
  assert.equal(e.sent.length, 1);
  assert.equal(e.sent[0].subject, '[Buspilot check] gtfs daily run missed');
  assert.equal(e.sent[0].to, 'team@example.org');
  assert.match(e.sent[0].text, /started 31 hours ago .*more than 24 hours/);
});

test('no successful run at all, or GitHub fails: an email too', async () => {
  const e = env();
  assert.equal(await checkGtfsDaily(e, { fetchFn: github([]), now: NOW }), 'alerted');
  assert.match(e.sent[0].text, /no successful gtfs daily run/);
  assert.equal(await checkGtfsDaily(e, { fetchFn: github([], 403), now: NOW }), 'alerted');
  assert.match(e.sent[1].text, /could not ask GitHub: HTTP 403/);
});

test('email failures are reported, not thrown', async () => {
  const e = env({ EMAIL: { send: async () => { throw Object.assign(new Error('x'), { code: 'E_RECIPIENT_NOT_ALLOWED' }); } } });
  assert.equal(await checkGtfsDaily(e, { fetchFn: github([]), now: NOW }), 'alert_failed');
  const unset = env({ ALERT_TO: undefined });
  assert.equal(await checkGtfsDaily(unset, { fetchFn: github([]), now: NOW }), 'alert_failed');
});

test('off by default: no request, no email', async () => {
  const e = env({ CHECK_GTFS_DAILY: 'off' });
  const f = github([]);
  assert.deepEqual(await run(e, { fetchFn: f, now: NOW }), {});
  assert.equal(f.calls.length, 0);
  assert.equal(e.sent.length, 0);
});

test('the age limit can be changed', async () => {
  const e = env({ GTFS_DAILY_MAX_AGE_HOURS: '48' });
  assert.equal(await checkGtfsDaily(e, { fetchFn: github([ok(30)]), now: NOW }), 'ok');
});

test('a run whose job was skipped (workflow off) does not count', async () => {
  const e = env();
  const f = github([{ started: hoursAgo(7), job: 'skipped' }, ok(31)]);
  assert.equal(await checkGtfsDaily(e, { fetchFn: f, now: NOW }), 'alerted');
  assert.match(e.sent[0].text, /started 31 hours ago/);
});

test('a long run yesterday does not hide a missed day', async () => {
  // Yesterday's run started at 04:00 JST and took four hours; none today.
  const e = env();
  assert.equal(await checkGtfsDaily(e, { fetchFn: github([ok(31)]), now: NOW }), 'alerted');
});
