import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DAILY_CRON, ENGINE_CRON, checkEngine, checkGtfsDaily, run } from './index.js';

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

// Engine check (server#24): a stand-in for /healthz and for the state object.
const healthz = (...answers) => {
  const calls = [];
  const fn = async (url) => {
    calls.push(String(url));
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (a instanceof Error) throw a;
    return Response.json(a.body, { status: a.status });
  };
  fn.calls = calls;
  return fn;
};
const up = { status: 200, body: { status: 'ok', database: 'ok', cacheLoaded: true } };
const degraded = { status: 503, body: { status: 'degraded', database: 'unreachable', cacheLoaded: true } };
const memory = () => {
  const s = { value: null, writes: 0 };
  s.get = async () => s.value;
  s.put = async (v) => { s.value = v; s.writes += 1; };
  return s;
};
const engineEnv = (o = {}) => env({ CHECK_ENGINE: 'on', CHECK_GTFS_DAILY: 'off', ...o });
const at = (min) => NOW + min * 60_000;
const FRESH = { failures: 0, alerted: false, since: null, startedAt: null, uncleanEnds: null, unreported: 0, restartAlertAt: null, memoryAlerted: false };
// A healthy answer from an engine with `process` (server#342).
// uncleanEnds: the engine's count of unclean ends (engine/src/lifecycle.ts).
const running = (startedAt, uncleanEnds = 0, mem = 'ok') => ({ status: 200, body: { status: 'ok', database: 'ok', cacheLoaded: true, process: { startedAt, lastExit: 'clean', uncleanEnds, memory: mem } } });

test('engine healthy: no email, no state write', async () => {
  const e = engineEnv();
  const s = memory();
  const f = healthz(up);
  assert.equal(await checkEngine(e, { fetchFn: f, now: NOW, state: s }), 'ok');
  assert.equal(f.calls[0], 'https://engine.buspilot.org/healthz');
  assert.equal(e.sent.length, 0);
  assert.equal(s.writes, 0);
});

test('engine down: one email after two failures, none while down, one when back', async () => {
  const e = engineEnv();
  const s = memory();
  const check = (answer, min) => checkEngine(e, { fetchFn: healthz(answer), now: at(min), state: s });
  assert.equal(await check(degraded, 0), 'failing');
  assert.equal(e.sent.length, 0);
  assert.equal(await check(degraded, 5), 'alerted');
  assert.equal(e.sent.length, 1);
  assert.equal(e.sent[0].subject, '[Buspilot check] engine not answering');
  assert.match(e.sent[0].text, /HTTP 503, status "degraded", database unreachable\./);
  assert.match(e.sent[0].text, /failed the check 2 times in a row, about five minutes apart, since 2026-12-23T02:00:00\.000Z/);
  const writes = s.writes;
  for (let m = 10; m <= 60; m += 5) assert.equal(await check(degraded, m), 'still_down');
  assert.equal(e.sent.length, 1);
  assert.equal(s.writes, writes, 'no writes while down');
  assert.equal(await check(up, 65), 'recovered');
  assert.equal(e.sent.length, 2);
  assert.equal(e.sent[1].subject, '[Buspilot check] engine answers again');
  assert.match(e.sent[1].text, /for about 65 minutes/);
  assert.deepEqual(s.value, FRESH);
});

test('engine: one failed check alone sends nothing', async () => {
  const e = engineEnv();
  const s = memory();
  assert.equal(await checkEngine(e, { fetchFn: healthz(degraded), now: NOW, state: s }), 'failing');
  assert.equal(await checkEngine(e, { fetchFn: healthz(up), now: at(5), state: s }), 'ok');
  assert.equal(e.sent.length, 0);
  assert.deepEqual(s.value, FRESH);
});

test('engine: no answer, a network error and a 200 without "ok" all count as failures', async () => {
  const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
  const cases = [
    [timeout, /no answer within 10 seconds/],
    [new TypeError('x'), /the request failed \(TypeError\)/],
    [{ status: 200, body: { status: 'degraded', cacheLoaded: false } }, /HTTP 200, status "degraded", caches not loaded/],
    [{ status: 502, body: null }, /HTTP 502\./],
  ];
  for (const [answer, text] of cases) {
    const e = engineEnv({ ENGINE_FAILURES_BEFORE_ALERT: '1' });
    assert.equal(await checkEngine(e, { fetchFn: healthz(answer), now: NOW, state: memory() }), 'alerted');
    assert.match(e.sent[0].text, text);
  }
});

test('engine: a failed email is tried again at the next check', async () => {
  let fail = true;
  const e = engineEnv({ ENGINE_FAILURES_BEFORE_ALERT: '1', EMAIL: { send: async () => { if (fail) throw new Error('x'); } } });
  const s = memory();
  assert.equal(await checkEngine(e, { fetchFn: healthz(degraded), now: NOW, state: s }), 'alert_failed');
  fail = false;
  assert.equal(await checkEngine(e, { fetchFn: healthz(degraded), now: at(5), state: s }), 'alerted');
  assert.equal(await checkEngine(e, { fetchFn: healthz(degraded), now: at(10), state: s }), 'still_down');
});

test('crons: the five-minute one runs only the engine check, the daily one only the daily checks', async () => {
  const both = engineEnv({ CHECK_GTFS_DAILY: 'on' });
  const f = healthz(up);
  assert.deepEqual(await run(both, { fetchFn: f, now: NOW, cron: ENGINE_CRON, state: memory() }), { engine: 'ok' });
  assert.deepEqual(await run(both, { fetchFn: github([ok(7)]), now: NOW, cron: '0 2 * * *', state: memory() }), { gtfs_daily: 'ok' });
  assert.deepEqual(await run(engineEnv({ CHECK_ENGINE: 'off' }), { fetchFn: f, now: NOW, cron: ENGINE_CRON, state: memory() }), {});
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await run(engineEnv(), { fetchFn: f, now: NOW, cron: ENGINE_CRON }), { engine: 'no_state' });
});

test('engine: an unknown cron runs nothing', async () => {
  const f = healthz(up);
  assert.deepEqual(await run(engineEnv({ CHECK_GTFS_DAILY: 'on' }), { fetchFn: f, now: NOW, cron: '*/10 * * * *', state: memory() }), {});
  assert.equal(f.calls.length, 0);
  assert.equal(DAILY_CRON, '0 2 * * *');
});

test('engine: a malformed stored state counts as a fresh start', async () => {
  const e = engineEnv();
  const s = memory();
  s.value = { failures: 'x', since: 'y' };
  assert.equal(await checkEngine(e, { fetchFn: healthz(degraded), now: NOW, state: s }), 'failing');
  assert.deepEqual(s.value, { ...FRESH, failures: 1, since: NOW });
  assert.equal(e.sent.length, 0);
});

test('engine: a failed recovery email is tried again, failed alerts do not rewrite the state', async () => {
  let fail = true;
  const e = engineEnv({ ENGINE_FAILURES_BEFORE_ALERT: '1', EMAIL: { send: async () => { if (fail) throw new Error('x'); } } });
  const s = memory();
  assert.equal(await checkEngine(e, { fetchFn: healthz(degraded), now: NOW, state: s }), 'alert_failed');
  const writes = s.writes;
  assert.equal(await checkEngine(e, { fetchFn: healthz(degraded), now: at(5), state: s }), 'alert_failed');
  assert.equal(s.writes, writes);
  fail = false;
  assert.equal(await checkEngine(e, { fetchFn: healthz(degraded), now: at(10), state: s }), 'alerted');
  fail = true;
  assert.equal(await checkEngine(e, { fetchFn: healthz(up), now: at(15), state: s }), 'alert_failed');
  assert.equal(s.value.alerted, true);
  fail = false;
  assert.equal(await checkEngine(e, { fetchFn: healthz(up), now: at(20), state: s }), 'recovered');
  assert.equal(s.value.alerted, false);
});

test('engine: another ENGINE_URL, and a body that times out', async () => {
  const e = engineEnv({ ENGINE_URL: 'https://engine.example.org', ENGINE_FAILURES_BEFORE_ALERT: '1' });
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(String(url));
    return { status: 200, json: async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); } };
  };
  assert.equal(await checkEngine(e, { fetchFn, now: NOW, state: memory() }), 'alerted');
  assert.equal(calls[0], 'https://engine.example.org/healthz');
  assert.match(e.sent[0].text, /HTTP 200, the body did not arrive within 10 seconds\./);
  assert.match(e.sent[0].text, /failed the check once,/);
});

test('engine ended uncleanly: one email, at most one an hour, the ones in between counted later (server#342)', async () => {
  const e = engineEnv();
  const s = memory();
  const check = (answer, min) => checkEngine(e, { fetchFn: healthz(answer), now: at(min), state: s });
  assert.equal(await check(running('2026-12-23T01:00:00.000Z', 3), 0), 'ok', 'first sight: earlier ends are not news');
  assert.equal(await check(running('2026-12-23T01:00:00.000Z', 3), 5), 'ok');
  assert.equal(s.writes, 1, 'the first answer is stored once');
  assert.equal(await check(running('2026-12-23T02:09:00.000Z', 4), 10), 'restart_alerted');
  assert.equal(e.sent.length, 1);
  assert.equal(e.sent[0].subject, '[Buspilot check] engine restarted');
  assert.match(e.sent[0].text, /ended uncleanly once since the last such email:\nit was killed or crashed, not stopped, and Docker started it again\.\nIt now runs since 2026-12-23T02:09:00\.000Z\./);
  assert.match(e.sent[0].text, /Most likely it ran out of memory/);
  // Two ends between two checks count as two.
  assert.equal(await check(running('2026-12-23T02:14:00.000Z', 6), 15), 'restart_held');
  assert.equal(await check(running('2026-12-23T02:14:00.000Z', 6), 20), 'ok');
  assert.equal(e.sent.length, 1);
  // The engine stays up: the held ones are still reported once the hour is over.
  assert.equal(await check(running('2026-12-23T02:14:00.000Z', 6), 71), 'restart_alerted');
  assert.match(e.sent[1].text, /ended uncleanly 2 times since the last such email/);
  assert.equal(await check(running('2026-12-23T02:14:00.000Z', 6), 76), 'ok');
  assert.equal(e.sent.length, 2);
});

test('engine: an unclean end followed by a clean restart (an update) before the next check is still seen', async () => {
  const e = engineEnv();
  const s = memory();
  const check = (answer, min) => checkEngine(e, { fetchFn: healthz(answer), now: at(min), state: s });
  await check(running('2026-12-23T01:00:00.000Z', 0), 0);
  // Killed, restarted (count 1), then updated cleanly: the count stays 1.
  assert.equal(await check(running('2026-12-23T02:09:00.000Z', 1), 10), 'restart_alerted');
});

test('engine: clean restarts send nothing; a lower count (a new volume) or an older engine without process is fine', async () => {
  const e = engineEnv();
  const s = memory();
  const check = (answer, min) => checkEngine(e, { fetchFn: healthz(answer), now: at(min), state: s });
  assert.equal(await check(up, 0), 'ok');
  assert.equal(await check(running('2026-12-23T01:00:00.000Z', 5), 5), 'ok');
  assert.equal(await check(running('2026-12-23T02:09:00.000Z', 5), 10), 'ok');
  assert.equal(await check(running('2026-12-23T02:14:00.000Z', 0), 15), 'ok');
  assert.equal(s.value.uncleanEnds, 0);
  assert.equal(await check(running('2026-12-23T02:19:00.000Z', 'x'), 20), 'ok');
  assert.equal(s.value.uncleanEnds, 0, 'a malformed count keeps the last one');
  assert.equal(e.sent.length, 0);
  // Malformed process fields are ignored, not trusted.
  assert.equal(await check({ status: 200, body: { status: 'ok', process: { startedAt: 'x', uncleanEnds: 9 } } }, 25), 'ok');
  assert.equal(s.value.startedAt, '2026-12-23T02:19:00.000Z');
  assert.equal(e.sent.length, 0);
});

test('engine: unclean ends while it was down go into the "answers again" email only', async () => {
  const e = engineEnv({ ENGINE_FAILURES_BEFORE_ALERT: '1' });
  const s = memory();
  const check = (answer, min) => checkEngine(e, { fetchFn: healthz(answer), now: at(min), state: s });
  await check(running('2026-12-23T01:00:00.000Z', 0), 0);
  assert.equal(await check(degraded, 5), 'alerted');
  assert.equal(await check(running('2026-12-23T02:08:00.000Z', 2), 10), 'recovered');
  assert.equal(e.sent.length, 2);
  assert.match(e.sent[1].text, /It started again at 2026-12-23T02:08:00\.000Z\.\nMeanwhile it ended uncleanly 2 times/);
  assert.equal(await check(running('2026-12-23T02:08:00.000Z', 2), 15), 'ok');
  assert.equal(e.sent.length, 2);
});

test('engine: one failed check, then an unclean end, without a "down" email: the restart email', async () => {
  const e = engineEnv();
  const s = memory();
  const check = (answer, min) => checkEngine(e, { fetchFn: healthz(answer), now: at(min), state: s });
  await check(running('2026-12-23T01:00:00.000Z', 0), 0);
  assert.equal(await check(degraded, 5), 'failing');
  assert.equal(await check(running('2026-12-23T02:08:00.000Z', 1), 10), 'restart_alerted');
});

test('engine memory high: one email until it is ok again; also in the same check as a recovery', async () => {
  const e = engineEnv({ ENGINE_FAILURES_BEFORE_ALERT: '1' });
  const s = memory();
  const check = (mem, min) => checkEngine(e, { fetchFn: healthz(running('2026-12-23T01:00:00.000Z', 0, mem)), now: at(min), state: s });
  assert.equal(await check('ok', 0), 'ok');
  assert.equal(await check('high', 5), 'memory_alerted');
  assert.equal(e.sent[0].subject, '[Buspilot check] engine memory high');
  assert.match(e.sent[0].text, /more than 80 % of its memory limit/);
  assert.equal(await check('high', 10), 'ok');
  assert.equal(e.sent.length, 1);
  assert.equal(await check('ok', 15), 'ok');
  assert.equal(await checkEngine(e, { fetchFn: healthz(degraded), now: at(20), state: s }), 'alerted');
  assert.equal(await check('high', 25), 'recovered+memory_alerted');
});

test('engine: a failed memory or restart email is tried again at the next check', async () => {
  let fail = true;
  const mails = [];
  const e = engineEnv({ EMAIL: { send: async (m) => { if (fail) throw new Error('x'); mails.push(m); } } });
  const s = memory();
  const check = (answer, min) => checkEngine(e, { fetchFn: healthz(answer), now: at(min), state: s });
  await check(running('2026-12-23T01:00:00.000Z', 0), 0);
  assert.equal(await check(running('2026-12-23T01:00:00.000Z', 0, 'high'), 5), 'alert_failed');
  assert.equal(await check(running('2026-12-23T02:09:00.000Z', 1, 'high'), 10), 'alert_failed+alert_failed');
  fail = false;
  assert.equal(await check(running('2026-12-23T02:14:00.000Z', 1, 'high'), 15), 'restart_alerted+memory_alerted');
  assert.match(mails[0].text, /ended uncleanly once since the last such email/);
  assert.equal(await check(running('2026-12-23T02:14:00.000Z', 1, 'high'), 20), 'ok');
});
