/**
 * Which pushes the engine sends (server#15): kept apart from main.ts so the
 * combinations of FCM and ALERTS_DRY_RUN are tested. A dry run never sends
 * anything, even with FCM configured.
 */
import type { PushSender } from './types.ts';

export interface PushMode {
  /** Arrival alerts and follow notices: 'off', 'dry_run' (claimed and logged), or the sender. */
  alerts: 'off' | 'dry_run' | PushSender;
  /** News pushes and retention warnings: null when off (no FCM, or a dry run). */
  other: PushSender | null;
}

export function pushMode(fcm: PushSender | null, dryRun: boolean): PushMode {
  if (dryRun) return { alerts: 'dry_run', other: null };
  return fcm === null ? { alerts: 'off', other: null } : { alerts: fcm, other: fcm };
}
