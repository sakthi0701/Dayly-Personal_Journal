import { DEFAULT_TIME_ZONE, dayOf, daysBetween, todayStr } from '@/lib/utils/day';

/**
 * Converts an ISO timestamp to a human-readable relative date string.
 * Uses IST for the "today" boundary so day-breaks are user-aligned.
 * Returns 'Future' for entries timestamped ahead of today (e.g. edited with a future date),
 * so callers can filter them out before building AI context.
 */
export function toRelativeDate(isoString?: string | null): string {
  if (!isoString) return '';
  const parsed = Date.parse(isoString);
  if (isNaN(parsed)) return '';

  // Days are the user's 04:00-based days (lib/utils/day.ts), in IST.
  const diffDays = daysBetween(dayOf(new Date(parsed), DEFAULT_TIME_ZONE), todayStr(DEFAULT_TIME_ZONE));

  if (diffDays < 0) return 'Future';   // edited with a future timestamp
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  if (diffDays < 7) return `${diffDays} days ago`;
  if (diffDays < 10) return '1 week ago';
  if (diffDays < 17) return '2 weeks ago';
  if (diffDays < 24) return '3 weeks ago';
  if (diffDays < 45) return '1 month ago';
  return `${Math.floor(diffDays / 30)} months ago`;
}
