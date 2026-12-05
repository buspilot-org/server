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

interface RawRecord {
  fields: string[];
  /** Line the record starts on. */
  line: number;
}

interface Records {
  records: RawRecord[];
  skippedLines: number[];
  /** Why the first skipped row was skipped. */
  firstSkipReason: string | null;
}

/** Splits CSV text into records of raw fields, with the line each starts on. */
function readRecords(text: string, skipBadRows: boolean): Records {
  const records: RawRecord[] = [];
  const skippedLines: number[] = [];
  let firstSkipReason: string | null = null;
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
    firstSkipReason ??= message;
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
      records.push({ fields: record, line: recordLine });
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
    records.push({ fields: record, line: recordLine });
  }
  // Blank lines (a record with one empty field) carry nothing.
  return { records: records.filter((r) => !(r.fields.length === 1 && r.fields[0] === '')), skippedLines, firstSkipReason };
}

/** Splits CSV text into records of raw fields. */
export function parseRecords(text: string): string[][] {
  return readRecords(text, false).records.map((r) => r.fields);
}

export function parseCsv(text: string, options: CsvOptions = {}): CsvTable {
  const { records: all, skippedLines, firstSkipReason } = readRecords(text, options.skipBadRows ?? false);
  const records = all.map((r) => r.fields);
  const notes: string[] = [];
  // A skipped row before the first kept one was the header: no columns to map rows to.
  const firstSkipped = skippedLines[0];
  if (firstSkipped !== undefined && firstSkipped < (all[0]?.line ?? Infinity)) {
    throw new CsvError(firstSkipped, `the header row is broken: ${firstSkipReason ?? ''}`);
  }
  const first = records[0];
  if (!first) return { header: [], rows: [], notes, skippedLines };
  const header = first.map((h) => h.trim());
  if (header.some((h, j) => h !== first[j])) notes.push('header-spaces');
  const seen = new Set<string>();
  for (const h of header) {
    if (h !== '' && seen.has(h)) throw new CsvError(1, `duplicate column ${h}`);
    seen.add(h);
  }
  const rows: Record<string, string>[] = [];
  let long = false;
  for (let r = 1; r < records.length; r++) {
    const rec = records[r] ?? [];
    if (rec.length > header.length && rec.slice(header.length).some((v) => v.trim() !== '')) long = true;
    // No prototype: a column named __proto__ is just a column.
    const row = Object.create(null) as Record<string, string>;
    header.forEach((h, j) => {
      if (h !== '') row[h] = (rec[j] ?? '').trim();
    });
    rows.push(row);
  }
  if (long) notes.push('extra-fields');
  return { header, rows, notes, skippedLines };
}
