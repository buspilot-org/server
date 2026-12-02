/** An imported operator's timetable for timetable-based alerts (server#94), as the store caches it. */
import type { CalendarRow, ImportedTimetable } from '../../src/store/store.ts';
import { OPERATOR, ROUTE, TZ, hhmm } from './harness.ts';

export const weekdays: CalendarRow = {
  id: 'wk', weekdays: 0b0011111, startDate: '2026-04-01', endDate: '2027-03-31', skipNationalHolidays: false,
  // Year-end break, but one Sunday added.
  added: [{ start: '2026-12-27', end: '2026-12-27' }], removed: [{ start: '2026-12-25', end: '2027-01-03' }],
};
export const daily: CalendarRow = { id: 'daily', weekdays: 127, startDate: '2026-04-01', endDate: '2027-03-31', skipNationalHolidays: false, added: [], removed: [] };
export const holidaysOff: CalendarRow = { ...daily, id: 'holidays-off', skipNationalHolidays: true };

export const stop = (patternId: string, sequence: number, n: number, arr: number, dep = arr) => ({
  patternId, sequence, stopId: `stop-${n}`, lon: 135, lat: 35, distAlongShape: null, arrivalOffsetS: arr, departureOffsetS: dep,
});

/** Stops 1–4, 5 min apart; a loop that serves stop 2 twice; a route the follows cannot see. */
export function timetable(over: Partial<ImportedTimetable> = {}): ImportedTimetable {
  return {
    operatorId: OPERATOR,
    timezone: TZ,
    patterns: [
      { id: 'P1', operatorId: OPERATOR, routeId: ROUTE, shapeId: null },
      { id: 'LOOP', operatorId: OPERATOR, routeId: ROUTE, shapeId: null },
      { id: 'OTHER', operatorId: OPERATOR, routeId: 'route-other', shapeId: null },
    ],
    patternStops: [
      // Out of order on purpose: sorted by sequence when indexed.
      stop('P1', 4, 4, 900), stop('P1', 1, 1, 0), stop('P1', 2, 2, 300), stop('P1', 3, 3, 600, 660),
      stop('LOOP', 1, 2, 0), stop('LOOP', 2, 3, 600), stop('LOOP', 3, 2, 1200),
      stop('OTHER', 1, 2, 0), stop('OTHER', 2, 4, 600),
    ],
    trips: [
      { id: 'T0800', patternId: 'P1', startTimeS: hhmm('08:00'), calendarId: 'wk' },
      { id: 'T0900', patternId: 'P1', startTimeS: hhmm('09:00'), calendarId: 'wk' },
      { id: 'NIGHT', patternId: 'P1', startTimeS: hhmm('25:10'), calendarId: 'daily' },
      { id: 'EARLY', patternId: 'P1', startTimeS: hhmm('00:01'), calendarId: 'daily' },
      { id: 'L1000', patternId: 'LOOP', startTimeS: hhmm('10:00'), calendarId: 'daily' },
      { id: 'H1100', patternId: 'P1', startTimeS: hhmm('11:00'), calendarId: 'holidays-off' },
      { id: 'O0800', patternId: 'OTHER', startTimeS: hhmm('08:00'), calendarId: 'daily' },
    ],
    calendars: [weekdays, daily, holidaysOff],
    holidays: ['2026-11-23'],
    ...over,
  };
}
