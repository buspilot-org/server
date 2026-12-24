/** Writes CSV as GTFS asks for it: comma, CRLF, quotes only where needed. */
export type Cell = string | number | null;

/** A text as it is in the file. A line break or another control character in a name is never meant; GTFS forbids line breaks. */
export const cellText = (value: string | number): string => String(value).replace(/\s*\p{Cc}[\p{Cc}\s]*/gu, ' ').trim();

function cell(value: Cell): string {
  if (value === null) return '';
  const s = cellText(value);
  return /[",]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export function writeCsv(header: readonly string[], rows: readonly (readonly Cell[])[]): string {
  return [header, ...rows].map((r) => `${r.map(cell).join(',')}\r\n`).join('');
}
