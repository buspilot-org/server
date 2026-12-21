// Buspilot outside checks (server#335): a Cloudflare Worker on crons, with
// no route. Once a day: did the gtfs daily run (GitHub Actions,
// .github/workflows/gtfs-daily.yml, server#333) succeed recently? Every five
// minutes: does the engine answer /healthz with "ok" (server#24)? A failed
// check sends one plain-text email to the team.
//
// Logs say only which check ran and its outcome; never addresses. The
// Worker's entry and its state object are in worker.js; this file has no
// Cloudflare imports, so the tests run in Node.

/** The crons, as in wrangler.jsonc; any other cron runs nothing and is logged. */
export const DAILY_CRON = '0 2 * * *';
export const ENGINE_CRON = '*/5 * * * *';

/**
 * Runs the checks of this cron that are switched on. Returns the outcome per
 * check, for tests and the log.
 */
export async function run(env, { fetchFn = fetch, now = Date.now(), cron = DAILY_CRON, state = null } = {}) {
  const outcomes = {};
  if (cron !== DAILY_CRON && cron !== ENGINE_CRON) {
    console.error(`checks: unknown cron ${JSON.stringify(String(cron).slice(0, 40))}; nothing run`);
    return outcomes;
  }
  if (cron === ENGINE_CRON) {
    if (env.CHECK_ENGINE === 'on') {
      outcomes.engine = state
        ? await checkEngine(env, { fetchFn, now, state })
        : 'no_state';
    }
  } else if (env.CHECK_GTFS_DAILY === 'on') {
    outcomes.gtfs_daily = await checkGtfsDaily(env, { fetchFn, now });
  }
  console.log(`checks: ${JSON.stringify(outcomes)}`);
  return outcomes;
}

/**
 * Does the engine answer GET /healthz with 200 and status "ok"? After
 * ENGINE_FAILURES_BEFORE_ALERT (2) failed checks in a row, one email; when it
 * answers again, one more. Nothing in between, however long it is down.
 * The state is written only when it changes.
 */
export async function checkEngine(env, { fetchFn, now, state }) {
  const base = env.ENGINE_URL ?? 'https://engine.buspilot.org';
  const threshold = Math.max(1, Number(env.ENGINE_FAILURES_BEFORE_ALERT ?? 2) || 2);
  const problem = await engineProblem(base, fetchFn);
  const stored = (await state.get()) ?? {};
  const prev = {
    failures: Math.max(0, Number(stored.failures) || 0),
    alerted: stored.alerted === true,
    since: Number.isFinite(stored.since) ? stored.since : null,
  };

  if (!problem) {
    if (prev.alerted) {
      const minutes = prev.since ? Math.round((now - prev.since) / 60_000) : null;
      const sent = await alert(env, 'engine answers again', [
        `The engine answers ${base}/healthz with "ok" again.`,
        minutes === null ? '' : `It failed the check for about ${minutes} minutes, from ${new Date(prev.since).toISOString()}.`,
      ].join('\n').trim());
      if (!sent) return 'alert_failed';
    }
    if (prev.failures || prev.alerted) await state.put({ failures: 0, alerted: false, since: null });
    return prev.alerted ? 'recovered' : 'ok';
  }

  if (prev.alerted) return 'still_down';
  const failures = Math.min(prev.failures + 1, threshold);
  const since = prev.since ?? now;
  const save = async (next) => {
    if (next.failures !== prev.failures || next.alerted !== prev.alerted || next.since !== prev.since) await state.put(next);
  };
  if (failures < threshold) {
    await save({ failures, alerted: false, since });
    return 'failing';
  }
  const sent = await alert(env, 'engine not answering', [
    `${base}/healthz: ${problem}`,
    `It failed the check ${failures === 1 ? 'once' : `${failures} times in a row, about five minutes apart`}, since ${new Date(since).toISOString()}.`,
    '',
    'Riders and crews may see no or old live positions until it answers again. Docker does not',
    'restart an unhealthy engine: look at the host (deploy/README.md), its logs and the database.',
    'One more email follows when it answers again.',
  ].join('\n'));
  await save({ failures, alerted: sent, since });
  return sent ? 'alerted' : 'alert_failed';
}

/** null when the engine is healthy; otherwise what was wrong, without the body's counters. */
async function engineProblem(base, fetchFn) {
  let res;
  try {
    res = await fetchFn(new URL('/healthz', base), {
      headers: { accept: 'application/json', 'user-agent': 'buspilot-checks' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : 'error';
    return name === 'TimeoutError' ? 'no answer within 10 seconds.' : `the request failed (${name}).`;
  }
  let body = null;
  let bodyProblem = null;
  try {
    body = await res.json();
  } catch (error) {
    const name = error instanceof Error ? error.name : 'error';
    bodyProblem = name === 'TimeoutError' ? 'the body did not arrive within 10 seconds' : 'no readable JSON body';
  }
  if (res.status === 200 && body?.status === 'ok') return null;
  const parts = [`HTTP ${res.status}`];
  if (bodyProblem) parts.push(bodyProblem);
  if (typeof body?.status === 'string') parts.push(`status "${body.status.slice(0, 20)}"`);
  if (body?.database === 'unreachable') parts.push('database unreachable');
  if (body?.cacheLoaded === false) parts.push('caches not loaded');
  return `${parts.join(', ')}.`;
}

/**
 * Did a daily run on main that started within the last GTFS_DAILY_MAX_AGE_HOURS
 * (24) hours succeed? If not, an email. Counting from the start, not the end,
 * keeps the answer the same however long a run took.
 */
export async function checkGtfsDaily(env, { fetchFn, now }) {
  const maxAgeH = Number(env.GTFS_DAILY_MAX_AGE_HOURS ?? 24);
  const repo = env.GITHUB_REPOSITORY ?? 'buspilot-org/server';
  let problem;
  try {
    const last = await lastSuccessfulRun(repo, env.GITHUB_TOKEN, fetchFn);
    if (!last) {
      problem = 'GitHub lists no successful gtfs daily run on main.';
    } else {
      const ageH = (now - last.getTime()) / 3600_000;
      if (ageH <= maxAgeH) return 'ok';
      problem = `The last successful gtfs daily run started ${Math.floor(ageH)} hours ago (${last.toISOString()}), more than ${maxAgeH} hours.`;
    }
  } catch (error) {
    problem = `The check could not ask GitHub: ${error instanceof Error ? error.message : 'error'}.`;
  }
  return (await alert(env, 'gtfs daily run missed', [
    problem,
    '',
    'Next timetables switch on their start date only when the run succeeds.',
    'Check the workflow, rerun it by hand if needed (Actions -> gtfs daily run -> Run workflow),',
    'and see whether GitHub turned the schedule off after 60 days without activity.',
    '',
    `https://github.com/${repo}/actions/workflows/gtfs-daily.yml`,
  ].join('\n'))) ? 'alerted' : 'alert_failed';
}

/**
 * Start time of the newest run of gtfs-daily.yml on main whose import job
 * succeeded, or null. A run whose job was skipped (the workflow switched off)
 * can also be listed as a success, so the job's own conclusion decides.
 */
export async function lastSuccessfulRun(repo, token, fetchFn) {
  const api = `https://api.github.com/repos/${repo}/actions`;
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'buspilot-checks',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const get = async (url) => {
    const res = await fetchFn(url, { headers, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  const runs = await get(`${api}/workflows/gtfs-daily.yml/runs?branch=main&status=success&per_page=5`);
  for (const run of runs?.workflow_runs ?? []) {
    const jobs = await get(`${api}/runs/${Number(run.id)}/jobs`);
    if (!(jobs?.jobs ?? []).some((j) => j.conclusion === 'success')) continue;
    const at = new Date(run.run_started_at ?? run.created_at);
    if (Number.isNaN(at.getTime())) throw new Error('unreadable run time');
    return at;
  }
  return null;
}

/** One email to the team; false (and a log line) if it could not be sent. */
export async function alert(env, subject, text) {
  if (!env.EMAIL || !env.ALERT_TO || !env.ALERT_FROM) {
    console.error('checks: EMAIL, ALERT_TO or ALERT_FROM missing; alert not sent');
    return false;
  }
  try {
    await env.EMAIL.send({ from: env.ALERT_FROM, to: env.ALERT_TO, subject: `[Buspilot check] ${subject}`, text });
    return true;
  } catch (error) {
    console.error(`checks: alert not sent: ${error?.code ?? (error instanceof Error ? error.name : 'error')}`);
    return false;
  }
}

