/**
 * Who gets a feed's timetable in bulk (server#217, `gtfs_source.access`).
 * open: anyone, in the public area files. restricted: only signed-in app
 * clients.
 */
export type FeedAccess = 'open' | 'restricted';
