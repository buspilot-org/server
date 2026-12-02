/**
 * CSV as GTFS uses it (RFC 4180): comma separated, fields optionally in
 * double quotes, "" for a quote inside quotes, CRLF or LF line ends.
 *
 * Lenient where feeds in the wild differ without changing meaning (header
 * names with spaces, a trailing empty line, short rows); strict where a guess
 * could change data (a stray quote is an error, not a guess).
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
}

/** Splits CSV text into records of raw fields. */
export function parseRecords(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let i = 0;
  let line = 1;
  let quoted = false;
  let fieldStarted = false;
  const n = text.length;
  while (i < n) {
    const c = text.charAt(i);
    if (quoted) {
      if (c === '"') {
        if (text.charAt(i + 1) === '"') { field += '"'; i += 2; continue; }
        quoted = false;
        i++;
        const next = text.charAt(i);
        if (next !== '' && next !== ',' && next !== '\n' && next !== '\r') {
          throw new CsvError(line, 'unexpected character after a closing quote');
        }
        continue;
      }
      if (c === '\n') line++;
      field += c;
      i++;
      continue;
    }
    if (c === '"') {
      if (fieldStarted && field.trim() !== '') throw new CsvError(line, 'quote inside an unquoted field');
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
      records.push(record);
      record = [];
      field = '';
      fieldStarted = false;
      if (c === '\r' && text.charAt(i + 1) === '\n') i++;
      i++;
      line++;
      continue;
    }
    field += c;
    fieldStarted = true;
    i++;
  }
  if (quoted) throw new CsvError(line, 'unterminated quoted field');
  if (fieldStarted || field !== '' || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  // Blank lines (a record with one empty field) carry nothing.
  return records.filter((r) => !(r.length === 1 && r[0] === ''));
}

export function parseCsv(text: string): CsvTable {
  const records = parseRecords(text);
  const notes: string[] = [];
  const first = records[0];
  if (!first) return { header: [], rows: [], notes };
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
  return { header, rows, notes };
}
