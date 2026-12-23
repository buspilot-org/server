/** Writes CSV as GTFS asks for it: comma, CRLF, quotes only where needed. */
export type Cell = string | number | null;

function cell(value: Cell): string {
  if (value === null) return '';
  // A line break inside a name is never meant; GTFS forbids it.
  const s = String(value).replace(/\s*[\r\n\t]+\s*/g, ' ').trim();
  return /[",]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export function writeCsv(header: readonly string[], rows: readonly (readonly Cell[])[]): string {
  return [header, ...rows].map((r) => `${r.map(cell).join(',')}\r\n`).join('');
}
