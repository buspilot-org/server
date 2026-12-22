// Buspilot outside checks (server#335): a Cloudflare Worker on crons, with
// no route. Once a day: did the gtfs daily run (GitHub Actions,
// .github/workflows/gtfs-daily.yml, server#333) succeed recently? Every five
// minutes: does the engine answer /healthz with "ok" (server#24), and did it
// restart after being killed or run high on memory (server#342)? A failed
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
 *
 * While it answers, two more emails (server#342), from `process` in the
 * answer: the engine restarted after an unclean end (killed, most likely for
 * running out of memory, or crashed; a stop by Docker for an update or a
 * reboot is clean), at most one an hour, the ones held back counted in the
 * next; and its memory stayed high (once, until it is ok again).
 * The state is written only when it changes.
 */
export async function checkEngine(env, { fetchFn, now, state }) {
  const base = env.ENGINE_URL ?? 'https://engine.buspilot.org';
  const threshold = Math.max(1, Number(env.ENGINE_FAILURES_BEFORE_ALERT ?? 2) || 2);
  const { problem, process: proc } = await askEngine(base, fetchFn);
  const stored = (await state.get()) ?? {};
  const time = (v) => (Number.isFinite(v) ? v : null);
  const text = (v) => (typeof v === 'string' ? v : null);
  const prev = {
    failures: Math.max(0, Number(stored.failures) || 0),
    alerted: stored.alerted === true,
    since: time(stored.since),
    startedAt: text(stored.startedAt),
    // A restart after an unclean end whose email is still to send.
    pendingRestart: text(stored.pendingRestart),
    restartAlertAt: time(stored.restartAlertAt),
    restartsUnsent: Math.max(0, Number(stored.restartsUnsent) || 0),
    memoryAlerted: stored.memoryAlerted === true,
  };
  const save = async (next) => {
    if (Object.keys(next).some((k) => next[k] !== prev[k])) await state.put(next);
  };

  if (!problem) {
    const next = { ...prev, failures: 0, alerted: false, since: null };
    const outcomes = [];
    const restarted = proc !== null && prev.startedAt !== null && proc.startedAt !== prev.startedAt;
    const unclean = restarted && proc.lastExit === 'unclean';
    if (proc !== null) next.startedAt = proc.startedAt;
    if (prev.alerted) {
      const minutes = prev.since ? Math.round((now - prev.since) / 60_000) : null;
      const sent = await alert(env, 'engine answers again', [
        `The engine answers ${base}/healthz with "ok" again.`,
        minutes === null ? '' : `It failed the check for about ${minutes} minutes, from ${new Date(prev.since).toISOString()}.`,
        restarted ? `It started again at ${proc.startedAt}${unclean ? ', after an unclean end (killed, out of memory or crashed)' : ''}.` : '',
      ].join('\n').trim());
      if (!sent) return 'alert_failed';
      outcomes.push('recovered');
    } else if (unclean || prev.pendingRestart !== null || prev.restartsUnsent > 0) {
      // A restart while it was reported down goes into the email above only.
      const startedAt = unclean ? proc.startedAt : prev.pendingRestart;
      const held = prev.restartAlertAt !== null && now - prev.restartAlertAt < 3600_000;
      if (held && startedAt !== null) {
        next.restartsUnsent = prev.restartsUnsent + 1;
        next.pendingRestart = null;
        outcomes.push('restart_held');
      } else if (!held) {
        const more = prev.restartsUnsent + (startedAt !== null && prev.pendingRestart !== null && unclean ? 1 : 0);
        const sent = await alert(env, 'engine restarted', [
          startedAt === null
            ? `The engine at ${base} restarted after an unclean end more often than one email an hour.`
            : `The engine at ${base} started again at ${startedAt} after an unclean end: it was killed or crashed, not stopped.`,
          more > 0 ? `It did so at least ${more} more times since the last such email.` : '',
          '',
          'Most likely it ran out of memory. On the host:',
          'docker inspect --format \'{{.RestartCount}} {{.State.OOMKilled}}\' $(docker compose ps -q engine)',
          'and journalctl -k | grep -i oom. To raise the limit: deploy/README.md, "Engine memory as data grows".',
          'A stop by Docker (an update, a reboot) is clean and sends nothing. At most one such email an hour.',
        ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n'));
        if (sent) {
          next.restartAlertAt = now;
          next.restartsUnsent = 0;
          next.pendingRestart = null;
        } else if (startedAt !== null) {
          next.pendingRestart = startedAt;
        }
        outcomes.push(sent ? 'restart_alerted' : 'alert_failed');
      }
    }
    if (proc !== null) {
      if (proc.memory === 'high' && !prev.memoryAlerted) {
        const sent = await alert(env, 'engine memory high', [
          `The engine at ${base} has used more than 80 % of its memory limit for at least three minutes.`,
          'When it reaches the limit, it is killed and restarted, and riders and crews lose live data meanwhile.',
          'Raise its mem_limit: deploy/README.md, "Engine memory as data grows". The engine logs its figures',
          'once an hour (msg "memory"). One email until its memory is ok again.',
        ].join('\n'));
        next.memoryAlerted = sent;
        outcomes.push(sent ? 'memory_alerted' : 'alert_failed');
      } else if (proc.memory !== 'high') {
        next.memoryAlerted = false;
      }
    }
    await save(next);
    return outcomes.length ? outcomes.join('+') : 'ok';
  }

  if (prev.alerted) return 'still_down';
  const failures = Math.min(prev.failures + 1, threshold);
  const since = prev.since ?? now;
  if (failures < threshold) {
    await save({ ...prev, failures, alerted: false, since });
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
  await save({ ...prev, failures, alerted: sent, since });
  return sent ? 'alerted' : 'alert_failed';
}

/**
 * Asks the engine. problem: null when it is healthy, otherwise what was
 * wrong, without the body's counters. process: start time, how the last
 * process ended and memory state from a healthy answer, or null when it has none (an older
 * engine) or they do not look right.
 */
async function askEngine(base, fetchFn) {
  let res;
  try {
    res = await fetchFn(new URL('/healthz', base), {
      headers: { accept: 'application/json', 'user-agent': 'buspilot-checks' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : 'error';
    return { problem: name === 'TimeoutError' ? 'no answer within 10 seconds.' : `the request failed (${name}).`, process: null };
  }
  let body = null;
  let bodyProblem = null;
  try {
    body = await res.json();
  } catch (error) {
    const name = error instanceof Error ? error.name : 'error';
    bodyProblem = name === 'TimeoutError' ? 'the body did not arrive within 10 seconds' : 'no readable JSON body';
  }
  if (res.status === 200 && body?.status === 'ok') return { problem: null, process: processOf(body.process) };
  const parts = [`HTTP ${res.status}`];
  if (bodyProblem) parts.push(bodyProblem);
  if (typeof body?.status === 'string') parts.push(`status "${body.status.slice(0, 20)}"`);
  if (body?.database === 'unreachable') parts.push('database unreachable');
  if (body?.cacheLoaded === false) parts.push('caches not loaded');
  return { problem: `${parts.join(', ')}.`, process: null };
}

function processOf(p) {
  if (typeof p !== 'object' || p === null) return null;
  if (typeof p.startedAt !== 'string' || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(p.startedAt)) return null;
  const lastExit = p.lastExit === 'clean' || p.lastExit === 'unclean' ? p.lastExit : 'unknown';
  return { startedAt: p.startedAt, lastExit, memory: p.memory === 'high' ? 'high' : 'ok' };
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

