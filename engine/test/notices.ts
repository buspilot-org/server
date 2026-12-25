/** A database without notices, for tests of the public API that are about something else. */
import type { ApiNoticeStore } from '../src/api/notices.ts';

export const noNotices: ApiNoticeStore = {
  notices: () => Promise.resolve([]),
  create: () => Promise.resolve({ status: 'not_found' }),
  change: () => Promise.resolve({ status: 'not_found' }),
  withdraw: () => Promise.resolve({ status: 'not_found' }),
};
