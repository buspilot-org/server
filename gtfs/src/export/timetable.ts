/**
 * What an operator publishes, as read from the database (source.ts) and
 * written to the file (build.ts). Without any dependency: the engine's tests
 * build files from it too.
 */

/** A text per language, as stored: {"ja": …, "en": …, "ja-Hrkt": …}. */
export type Names = Record<string, string>;

export interface ExportSource {
  operator: { id: string; name: Names; timezone: string };
  publication: { licence: string; corporateNumber: string | null; website: string | null; phone: string | null; contactEmail: string | null };
  /** First and last day of the feed (yyyy-mm-dd). */
  from: string;
  to: string;
  /** The last day the national holidays are filled in for. */
  holidaysTo: string | null;
  routes: { id: string; gtfsId: string | null; name: Names; shortName: string | null; color: string | null; textColor: string | null; type: number; fareKind: 'free' | 'flat' | 'varies' | null; fareYen: number | null }[];
  stops: { id: string; gtfsId: string | null; name: Names; lat: number; lon: number; platformCode: string | null }[];
  shapes: { id: string; gtfsId: string | null; points: { lat: number; lon: number; dist: number }[] }[];
  patterns: { id: string; name: string; direction: number | null; stops: { sequence: number; stopId: string; arrival: number; departure: number; dist: number | null }[] }[];
  calendars: { id: string; gtfsId: string | null; name: string; weekdays: number; startDate: string; endDate: string }[];
  /** Days a calendar runs, or would by its weekdays alone. */
  days: { calendarId: string; day: string; regular: boolean; runs: boolean }[];
  trips: { id: string; gtfsId: string | null; patternId: string; routeId: string; calendarId: string; shapeId: string | null; startTime: number; headsign: Names | null }[];
}
