// Buspilot outside checks (server#335): a Cloudflare Worker on a cron, with
// no route. Today it has one check: did the gtfs daily run (GitHub Actions,
// .github/workflows/gtfs-daily.yml, server#333) succeed recently? If not, it
// sends one plain-text email to the team. Later it can check the engine too.
//
// Logs say only which check ran and its outcome; never addresses.


export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(run(env));
  },
};

/**
 * Runs the checks that are switched on. Returns the outcome per check, for
 * tests and the log.
 */
export async function run(env, { fetchFn = fetch, now = Date.now() } = {}) {
  const outcomes = {};
  if (env.CHECK_GTFS_DAILY === 'on') {
    outcomes.gtfs_daily = await checkGtfsDaily(env, { fetchFn, now });
  }
  console.log(`checks: ${JSON.stringify(outcomes)}`);
  return outcomes;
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

