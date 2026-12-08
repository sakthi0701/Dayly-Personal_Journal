/**
 * Single source of truth for "what day / what part of the day is it for the user".
 * Isomorphic (no window/DB access) — safe in API routes and client components.
 *
 * Every "today", "due today", "overdue", greeting and day bucket must go through these
 * helpers with the user's IANA time zone. Do NOT reintroduce `toISOString().slice(0,10)` or
 * `new Date().getHours()` for user-facing day logic: on Vercel those are UTC, which is why
 * screens disagreed between 00:00 and 05:30 IST.
 */

/** Fallback when no valid zone is supplied. Server-only paths (cron, Telegram) also run on IST. */
export const DEFAULT_TIME_ZONE = 'Asia/Kolkata';

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Accepts an IANA zone or the legacy 'IST'/'UTC' values the old settings stored. */
export function normalizeTimeZone(tz?: string | null): string {
  if (!tz) return DEFAULT_TIME_ZONE;
  if (tz === 'IST') return 'Asia/Kolkata';
  if (tz === 'UTC') return 'Etc/UTC';
  return isValidTimeZone(tz) ? tz : DEFAULT_TIME_ZONE;
}

/** YYYY-MM-DD of `date` as seen in `tz`. */
export function localDateStr(date: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

/**
 * Local YYYY-MM-DD for a stored date value. Plain dates ('2026-11-07', e.g. tasks.due_date) are
 * already calendar days and are returned as-is; full timestamps are converted into `tz`.
 */
export function toLocalDateStr(value: string, tz: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : localDateStr(new Date(value), tz);
}

// ── The user's day (starts at 04:00, not midnight) ────────────────────────────
// User-requested: late-night work belongs to the day that is ending. Between 00:00 and 03:59
// the app must still treat it as "yesterday" (focus totals, tasks due today, streak, habits,
// journal, Jarvis). Use dayOf/todayStr/dayWindow for anything about "today" or for bucketing
// activity timestamps into days. Do NOT switch these call sites back to localDateStr or to a
// midnight window: that brings back "Up late, no focus time yet" at 12:30 am.
// Plain calendar values (due dates, deadlines) are NOT shifted — keep using toLocalDateStr.

/** Hour (0–23, user's zone) at which a new day starts. */
export const DAY_START_HOUR = 4;
const DAY_START_MS = DAY_START_HOUR * 3_600_000;
const DAY_MS = 86_400_000;

/** The user's day (YYYY-MM-DD) that the moment `date` belongs to; 00:00–03:59 counts as the previous date. */
export function dayOf(date: Date, tz: string): string {
  return localDateStr(new Date(date.getTime() - DAY_START_MS), tz);
}

/** The user's current day (YYYY-MM-DD). */
export function todayStr(tz: string, now: Date = new Date()): string {
  return dayOf(now, tz);
}

/** `day` (YYYY-MM-DD) moved by `days` calendar days. */
export function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day.slice(0, 10)}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Milliseconds `tz` is ahead of UTC at `date` (IST → 19 800 000). */
function zoneOffsetMs(date: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(date);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour') % 24, n('minute'), n('second'));
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/**
 * UTC ISO range [start, end) of one user day, for timestamp queries.
 * `offsetDays` 0 = the current day, -1 = yesterday.
 */
export function dayWindow(tz: string, offsetDays = 0, now: Date = new Date()): { start: string; end: string; day: string } {
  const day = addDays(todayStr(tz, now), offsetDays);
  const startMs = dayStartMs(day, tz);
  return { start: new Date(startMs).toISOString(), end: new Date(startMs + DAY_MS).toISOString(), day };
}

/** UTC ms of 04:00 (DAY_START_HOUR) on the user day `day` (YYYY-MM-DD) in `tz`. */
export function dayStartMs(day: string, tz: string): number {
  const [y, m, d] = day.slice(0, 10).split('-').map(Number);
  const wallClockAsUtc = Date.UTC(y, m - 1, d, DAY_START_HOUR);
  return wallClockAsUtc - zoneOffsetMs(new Date(wallClockAsUtc), tz);
}

/**
 * Minutes after the 04:00 day start for a wall-clock "HH:MM" on that user day.
 * 00:00–03:59 belongs to the end of the day (the next calendar date), so 01:30 → 1290.
 */
export function clockToDayMinute(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  const minutes = h * 60 + m - DAY_START_HOUR * 60;
  return minutes < 0 ? minutes + 24 * 60 : minutes;
}

/** "Nov 5, 2026" for a YYYY-MM-DD calendar day (no zone shift). */
export function formatDayLabel(date: string): string {
  return new Date(`${date.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

/** 0–23 hour of `date` as seen in `tz`. */
export function localHour(date: Date, tz: string): number {
  const h = parseInt(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(date), 10);
  return Number.isNaN(h) ? date.getHours() : h % 24;
}

/** Whole calendar days from `fromStr` to `toStr` (both YYYY-MM-DD). Negative = `toStr` is in the past. */
export function daysBetween(fromStr: string, toStr: string): number {
  return Math.round((Date.parse(`${toStr.slice(0, 10)}T00:00:00Z`) - Date.parse(`${fromStr.slice(0, 10)}T00:00:00Z`)) / 86_400_000);
}

export type PartOfDay = 'night' | 'morning' | 'afternoon' | 'evening';

/** 00–04 night, 05–11 morning, 12–16 afternoon, 17–20 evening, 21–23 night. */
export function partOfDay(hour: number): PartOfDay {
  if (hour < 5 || hour >= 21) return 'night';
  if (hour < 12) return 'morning';
  if (hour < 17) return 'afternoon';
  return 'evening';
}

export function greeting(hour: number, name: string): string {
  switch (partOfDay(hour)) {
    case 'morning': return `Good morning ${name}.`;
    case 'afternoon': return `Good afternoon ${name}.`;
    case 'evening': return `Good evening ${name}.`;
    default: return hour < 5 ? `Up late, ${name}.` : 'Still at it.';
  }
}
