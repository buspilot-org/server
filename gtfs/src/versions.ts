/**
 * Which file of a feed is in the schedule tables, and when the next one
 * takes over (server#46, "Next timetables").
 *
 * The repository serves a feed's current file and, ahead of a timetable
 * change, its next file. Publishers often leave the old file's calendars
 * running past the new one's start, and the repository swaps next into
 * current only some time on the change date. So Buspilot switches by the
 * next file's own start date, not by the repository's swap:
 *
 * - a received file whose period has started is applied (if several are due,
 *   the one that starts latest wins; the others are withdrawn);
 * - a received next file that starts later is staged (it replaces an older
 *   staged one) and applied by the daily run on its start date (the run is
 *   at 04:00 Japan time, after the last trips of the day before);
 * - a staged file the repository no longer offers is withdrawn;
 * - a due file that starts earlier than the active timetable is withdrawn,
 *   never applied over it (e.g. a corrected copy of the old current file
 *   uploaded after the switch, before the repository's swap);
 * - a file whose period has no start counts as started.
 */
export interface VersionRow {
  id: string;
  fileUid: string;
  rid: 'current' | 'next';
  status: 'received' | 'staged' | 'active' | 'rejected' | 'duplicate' | 'superseded' | 'withdrawn';
  startsOn: string | null;
  fetchedAt: Date;
}

export interface VersionPlan {
  apply: string | null;
  stage: string | null;
  withdraw: string[];
}

/** Today's date in Japan (UTC+9, no daylight saving), YYYY-MM-DD. */
export function todayJst(now: Date = new Date()): string {
  return new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
}

/**
 * @param offered file uids the repository offers today (current and next);
 *   null when unknown (then nothing is withdrawn for that reason).
 */
export function planVersions(versions: VersionRow[], today: string, offered: Set<string> | null): VersionPlan {
  const withdraw = new Set<string>();
  const due: VersionRow[] = [];
  let stage: VersionRow | null = null;
  const byFetch = (a: VersionRow, b: VersionRow) => a.fetchedAt.getTime() - b.fetchedAt.getTime();

  for (const v of versions.filter((x) => x.status === 'staged' || x.status === 'received').sort(byFetch)) {
    if (v.status === 'staged' && offered && !offered.has(v.fileUid) && (v.startsOn === null || v.startsOn > today)) {
      withdraw.add(v.id);
      continue;
    }
    if (v.startsOn === null || v.startsOn <= today) {
      due.push(v);
    } else {
      if (stage) withdraw.add(stage.id);
      stage = v;
    }
  }
  const activeStart = versions.find((x) => x.status === 'active')?.startsOn ?? null;
  for (const v of [...due]) {
    if (activeStart !== null && v.startsOn !== null && v.startsOn < activeStart) {
      withdraw.add(v.id);
      due.splice(due.indexOf(v), 1);
    }
  }
  due.sort((a, b) => (a.startsOn ?? '').localeCompare(b.startsOn ?? '') || byFetch(a, b));
  const apply = due.pop() ?? null;
  for (const v of due) withdraw.add(v.id);
  // An already staged file stays staged: no change needed.
  const stageId = stage && stage.status !== 'staged' ? stage.id : null;
  return { apply: apply?.id ?? null, stage: stageId, withdraw: [...withdraw] };
}
