/**
 * Minimal JSON logger.
 *
 * Privacy rule (engine.md, "Security and privacy"): logs contain IDs and
 * states, never positions. Do not pass coordinates in `fields`.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

const order: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(level: LogLevel, write: (line: string) => void = (line) => process.stdout.write(line + '\n')): Logger {
  const emit = (lvl: LogLevel, msg: string, fields?: LogFields): void => {
    if (order[lvl] < order[level]) return;
    write(JSON.stringify({ time: new Date().toISOString(), level: lvl, msg, ...fields }));
  };
  return {
    debug: (msg, fields) => { emit('debug', msg, fields); },
    info: (msg, fields) => { emit('info', msg, fields); },
    warn: (msg, fields) => { emit('warn', msg, fields); },
    error: (msg, fields) => { emit('error', msg, fields); },
  };
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** Secrets that must never appear in a logged message (server#107). */
const secrets = new Set<string>();

/**
 * Registers values to hide in logged error messages: the database password,
 * the bucket keys. Values shorter than 4 characters are ignored, so they
 * can't blank out ordinary words.
 */
export function addSecrets(...values: (string | undefined)[]): void {
  for (const v of values) {
    if (v && v.length >= 4) secrets.add(v);
  }
}

/** Forgets the registered secrets (tests only). */
export function clearSecrets(): void {
  secrets.clear();
}

/** Hides credentials in a message: registered secrets and the user info of `scheme://user:password@`. */
export function redact(text: string): string {
  let out = text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s@/?#]*@/gi, '$1[redacted]@');
  // Longest first, so a secret that contains another is hidden as a whole.
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(s).join('[redacted]');
  return out;
}

/** Message of an unknown error, for logs, with credentials hidden. */
export function errorMessage(err: unknown): string {
  return redact(err instanceof Error ? err.message : String(err));
}
