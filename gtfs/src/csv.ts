/**
 * CSV as GTFS uses it (RFC 4180): comma separated, fields optionally in
 * double quotes, "" for a quote inside quotes, CRLF or LF line ends.
 *
 * Lenient where feeds in the wild differ without changing meaning (header
 * names with spaces, a trailing empty line, short rows); strict where a guess
 * could change data (a stray quote is an error, not a guess). Where rows are
 * independent of each other (translations.txt), a caller can ask to skip a
 * broken row instead of the whole file (server#162): the row is dropped, never
 * guessed at, and its line is reported.
 */

export class CsvError extends Error {
  readonly line: number;

  constructor(line: number, message: string) {
    super(`line ${String(line)}: ${message}`);
    this.line = line;
    this.name = 'CsvError';
  }
}

export interface CsvTable {
  /** Header names, trimmed. */
  header: string[];
  /** Rows as objects keyed by header name; values trimmed, missing ones ''. */
  rows: Record<string, string>[];
  /** Notes about leniency used (e.g. header names with spaces), for findings. */
  notes: string[];
  /** Lines of broken rows that were skipped (only with `skipBadRows`). */
  skippedLines: number[];
}

export interface CsvOptions {
  /**
   * Skip a row with a stray quote (and report its line) instead of failing
   * the file. Only for files whose rows don't depend on each other. Reading
   * starts again after the end of that line, so the file still fails where
   * that isn't safe: an unterminated quote, a broken header, or an odd
   * number of quotes in the rest of the line (it may open a field that runs
   * on, and the next "row" would be made up).
   */
  skipBadRows?: boolean;
}

interface Scan {
  skippedLines: number[];
  /** Why the first skipped row was skipped. */
  firstSkipReason: string | null;
}

/**
 * Splits CSV text into records of raw fields and hands each to `onRecord`
 * with the line it starts on, keeping none: a big file (stop_times.txt) is
 * never held as records (server#218). Blank lines are left out.
 */
function scanRecords(text: string, skipBadRows: boolean, onRecord: (fields: string[], line: number) => void, scan: Scan = { skippedLines: [], firstSkipReason: null }): Scan {
  const emit = (fields: string[], line: number): void => {
    if (!(fields.length === 1 && fields[0] === '')) onRecord(fields, line);
  };
  // Filled as the scan goes, so onRecord can see rows skipped so far.
  const { skippedLines } = scan;
  let record: string[] = [];
  let field = '';
  let i = 0;
  let line = 1;
  let recordLine = 1;
  let quoted = false;
  let fieldStarted = false;
  const n = text.length;
  /**
   * Drops the record being read and goes on after the end of this line.
   * `from`: where the rest of the line starts (after a stray quote itself).
   */
  const skipRow = (message: string, from = i): void => {
    if (!skipBadRows) throw new CsvError(line, message);
    let end = from;
    let quotes = 0;
    while (end < n && text.charAt(end) !== '\n' && text.charAt(end) !== '\r') {
      if (text.charAt(end) === '"') quotes++;
      end++;
    }
    if (quotes % 2 !== 0) throw new CsvError(line, `${message}, and the rest of the line leaves a quote open`);
    skippedLines.push(recordLine);
    scan.firstSkipReason ??= message;
    i = end;
    if (text.charAt(i) === '\r' && text.charAt(i + 1) === '\n') i++;
    i++;
    line++;
    recordLine = line;
    record = [];
    field = '';
    fieldStarted = false;
  };
  while (i < n) {
    const c = text.charAt(i);
    if (quoted) {
      if (c === '"') {
        if (text.charAt(i + 1) === '"') { field += '"'; i += 2; continue; }
        quoted = false;
        i++;
        const next = text.charAt(i);
        if (next !== '' && next !== ',' && next !== '\n' && next !== '\r') {
          skipRow('unexpected character after a closing quote'); // returns only when skipping
        }
        continue;
      }
      if (c === '\n' || (c === '\r' && text.charAt(i + 1) !== '\n')) line++;
      field += c;
      i++;
      continue;
    }
    if (c === '"') {
      if (fieldStarted && field.trim() !== '') {
        skipRow('quote inside an unquoted field', i + 1);
        continue; // skipRow returns only when skipping; it has moved past the line.
      }
      quoted = true;
      fieldStarted = true;
      field = '';
      i++;
      continue;
    }
    if (c === ',') {
      record.push(field);
      field = '';
      fieldStarted = false;
      i++;
      continue;
    }
    if (c === '\r' || c === '\n') {
      record.push(field);
      emit(record, recordLine);
      record = [];
      field = '';
      fieldStarted = false;
      if (c === '\r' && text.charAt(i + 1) === '\n') i++;
      i++;
      line++;
      recordLine = line;
      continue;
    }
    field += c;
    fieldStarted = true;
    i++;
  }
  if (quoted) throw new CsvError(line, 'unterminated quoted field');
  if (fieldStarted || field !== '' || record.length > 0) {
    record.push(field);
    emit(record, recordLine);
  }
  return scan;
}

/** Splits CSV text into records of raw fields. */
export function parseRecords(text: string): string[][] {
  const records: string[][] = [];
  scanRecords(text, false, (fields) => records.push(fields));
  return records;
}

export function parseCsv(text: string, options: CsvOptions = {}): CsvTable {
  const rows: Record<string, string>[] = [];
  const t = eachCsvRow(text, options, (row) => rows.push(row));
  return { ...t, rows };
}

/**
 * Like parseCsv, but hands each row to `onRow` instead of keeping it, for
 * files too big to hold as row objects (stop_times.txt, server#218). Same
 * header checks, notes and skipped lines; on an error `onRow` may already
 * have seen rows before it.
 */
export function eachCsvRow(text: string, options: CsvOptions, onRow: (row: Record<string, string>) => void): Omit<CsvTable, 'rows'> {
  const notes: string[] = [];
  // Changed by the callback below; an object, so the checks after it see that.
  const state: { header: string[] | null; long: boolean; headerBroken: boolean; duplicate: string | null } = { header: null, long: false, headerBroken: false, duplicate: null };
  const scan: Scan = { skippedLines: [], firstSkipReason: null };
  scanRecords(text, options.skipBadRows ?? false, (fields) => {
    if (state.headerBroken) return;
    const h = state.header;
    if (h === null) {
      // A row skipped before the header: no columns to map rows to. Reported
      // after the scan, so an unterminated quote is reported first, as before.
      if (scan.skippedLines.length > 0) {
        state.headerBroken = true;
        return;
      }
      const header = fields.map((f) => f.trim());
      if (header.some((name, j) => name !== fields[j])) notes.push('header-spaces');
      const seen = new Set<string>();
      for (const name of header) {
        // Reported after the scan, so a broken row later in the file is reported first, as before.
        if (name !== '' && seen.has(name)) state.duplicate ??= name;
        seen.add(name);
      }
      state.header = header;
      return;
    }
    if (fields.length > h.length && fields.slice(h.length).some((v) => v.trim() !== '')) state.long = true;
    // No prototype: a column named __proto__ is just a column.
    const row = Object.create(null) as Record<string, string>;
    for (let j = 0; j < h.length; j++) {
      const name = h[j] ?? '';
      if (name !== '') row[name] = (fields[j] ?? '').trim();
    }
    onRow(row);
  }, scan);
  const { skippedLines, firstSkipReason } = scan;
  if (state.duplicate !== null) throw new CsvError(1, `duplicate column ${state.duplicate}`);
  // Also when every row was skipped, the header among them.
  if (state.headerBroken || (state.header === null && skippedLines.length > 0)) {
    throw new CsvError(skippedLines[0] ?? 1, `the header row is broken: ${firstSkipReason ?? ''}`);
  }
  if (state.long) notes.push('extra-fields');
  return { header: state.header ?? [], notes, skippedLines };
}
