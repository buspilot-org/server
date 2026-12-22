/**
 * How the last engine process ended (server#342). The engine keeps one small
 * file next to its timetable file (TIMETABLES_DATA_DIR, a volume in Compose):
 * `running` from its start, `stopped` once it is told to stop (SIGTERM,
 * SIGINT). At the next start, `running` means the last one was killed or
 * crashed: in Docker most likely for running out of memory. A stop by Docker
 * (`docker compose stop`, `up` with a new image, a host reboot) is clean.
 * The uptime check in `checks/` emails after an unclean end.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from './log.ts';

/** clean: told to stop; unclean: killed or crashed; unknown: no file (first start, or an engine older than this). */
export type LastExit = 'clean' | 'unclean' | 'unknown';

const FILE = 'engine-lifecycle.json';

export class Lifecycle {
  readonly lastExit: LastExit;
  readonly #path: string;
  readonly #log: Logger;

  /** Reads how the last process ended, then marks this one as running. */
  constructor(dir: string, log: Logger) {
    this.#path = join(dir, FILE);
    this.#log = log;
    this.lastExit = this.#read();
    if (this.lastExit === 'unclean') log.warn('the last engine process did not stop cleanly (killed, out of memory or crashed)');
    this.#write('running');
  }

  /** Called when the engine is told to stop: the next start reads a clean end. */
  stopping(): void {
    this.#write('stopped');
  }

  #read(): LastExit {
    try {
      const v = (JSON.parse(readFileSync(this.#path, 'utf8')) as { state?: unknown }).state;
      return v === 'stopped' ? 'clean' : v === 'running' ? 'unclean' : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  #write(state: 'running' | 'stopped'): void {
    try {
      // Written whole and renamed, so a kill mid-write leaves the old file.
      const tmp = `${this.#path}.tmp`;
      mkdirSync(join(this.#path, '..'), { recursive: true });
      writeFileSync(tmp, JSON.stringify({ state, at: new Date().toISOString() }));
      renameSync(tmp, this.#path);
    } catch (error) {
      this.#log.warn('could not write the lifecycle file', { error: error instanceof Error ? error.message : 'error' });
    }
  }
}
