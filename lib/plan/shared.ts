/**
 * lib/plan/shared.ts — Day Plan rules shared by the server (lib/plan/day.ts) and the calendar UI.
 * Pure functions only: no database, no browser APIs. Design: concepts_brief.md (2026-11-18).
 *
 * Words used here:
 *  - box      = a plan_blocks row: what you planned (task, start, minutes). You drag these.
 *  - sitting  = what really happened: one or more focus sessions (time_blocks) on the same
 *               task with gaps of at most CONTINUOUS_GAP_MIN, drawn as ONE box ("same box if
 *               done continuously", owner's decision).
 *  - claim    = a sitting of the same task that starts no earlier than CLAIM_EARLY_MIN before a
 *               box "claims" it; the box is then started (late by sitting start − planned start).
 * Matching is worked out on every read and never stored, so a wrong match is fixed in code.
 */

/** Minutes per day on the calendar (04:00 → 04:00). */
export const DAY_MINUTES = 24 * 60;

/**
 * Waking window inside the 04:00 day: 07:00 → 02:00 (owner's usual hours, 2026-11-18).
 * Unaccounted time is only counted inside it. Kept here as the one place to change it.
 */
export const WAKE_START_MIN = 3 * 60;    // 07:00
export const WAKE_END_MIN = 22 * 60;     // 02:00 next calendar date

/** Two sessions of one task this close together are one sitting (covers a normal break). */
export const CONTINUOUS_GAP_MIN = 15;
/** A sitting may start this early and still count as starting its box. */
export const CLAIM_EARLY_MIN = 60;
/** Gaps shorter than this are not worth asking about. */
export const GAP_REPORT_MIN = 10;

export interface PlanBox {
  id: string;
  taskId: string;
  title: string;
  /** Parent task's title when the box is a subtask. */
  parentTitle: string | null;
  startMs: number;
  minutes: number;
}

export interface Session {
  id: string;
  taskId: string | null;
  title: string;
  startMs: number;
  /** End, or "now" while the session is running. */
  endMs: number;
  running: boolean;
  completed: boolean;
}

export interface Sitting {
  key: string;
  taskId: string | null;
  title: string;
  startMs: number;
  endMs: number;
  running: boolean;
  sessionIds: string[];
  /** Box this sitting started, if any. */
  boxId: string | null;
}

export type BoxStatus = 'upcoming' | 'due' | 'started' | 'missed';

export interface BoxView extends PlanBox {
  status: BoxStatus;
  sittingKey: string | null;
  /** Minutes between planned start and the sitting's start; negative = early. */
  lateMinutes: number | null;
}

export interface Interval { startMs: number; endMs: number; }

/** Merge sessions of the same task that follow each other within CONTINUOUS_GAP_MIN. */
export function toSittings(sessions: Session[]): Sitting[] {
  const sorted = [...sessions].sort((a, b) => a.startMs - b.startMs);
  const sittings: Sitting[] = [];
  for (const s of sorted) {
    const last = [...sittings].reverse().find((x) => x.taskId === s.taskId && x.title === s.title);
    if (last && s.startMs - last.endMs <= CONTINUOUS_GAP_MIN * 60_000) {
      last.endMs = Math.max(last.endMs, s.endMs);
      last.running = last.running || s.running;
      last.sessionIds.push(s.id);
      continue;
    }
    sittings.push({
      key: `sit:${s.id}`, taskId: s.taskId, title: s.title, startMs: s.startMs, endMs: s.endMs,
      running: s.running, sessionIds: [s.id], boxId: null,
    });
  }
  return sittings;
}

/** Give each box the earliest unclaimed sitting of its task, and work out its status. */
export function matchBoxes(boxes: PlanBox[], sittings: Sitting[], nowMs: number): BoxView[] {
  const sortedBoxes = [...boxes].sort((a, b) => a.startMs - b.startMs);
  const views: BoxView[] = [];
  for (const box of sortedBoxes) {
    const sitting = sittings
      .filter((s) => !s.boxId && s.taskId === box.taskId && s.startMs >= box.startMs - CLAIM_EARLY_MIN * 60_000)
      .sort((a, b) => a.startMs - b.startMs)[0];
    if (sitting) {
      sitting.boxId = box.id;
      views.push({ ...box, status: 'started', sittingKey: sitting.key, lateMinutes: Math.round((sitting.startMs - box.startMs) / 60_000) });
      continue;
    }
    const endMs = box.startMs + box.minutes * 60_000;
    const status: BoxStatus = nowMs < box.startMs ? 'upcoming' : nowMs < endMs ? 'due' : 'missed';
    views.push({ ...box, status, sittingKey: null, lateMinutes: null });
  }
  return views;
}

/** Sorted, merged union of intervals. */
export function mergeIntervals(list: Interval[]): Interval[] {
  const sorted = list.filter((i) => i.endMs > i.startMs).sort((a, b) => a.startMs - b.startMs);
  const out: Interval[] = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i.startMs <= last.endMs) last.endMs = Math.max(last.endMs, i.endMs);
    else out.push({ ...i });
  }
  return out;
}

/**
 * Unaccounted time: the waking window up to now, minus everything accounted for
 * (sittings, breaks, calendar events). Overlaps are counted once.
 */
export function unaccountedIntervals(dayStartMs: number, nowMs: number, accounted: Interval[]): Interval[] {
  const from = dayStartMs + WAKE_START_MIN * 60_000;
  const to = Math.min(nowMs, dayStartMs + WAKE_END_MIN * 60_000);
  if (to <= from) return [];
  const gaps: Interval[] = [];
  let cursor = from;
  for (const a of mergeIntervals(accounted)) {
    if (a.endMs <= cursor) continue;
    if (a.startMs >= to) break;
    if (a.startMs > cursor) gaps.push({ startMs: cursor, endMs: Math.min(a.startMs, to) });
    cursor = Math.max(cursor, a.endMs);
    if (cursor >= to) break;
  }
  if (cursor < to) gaps.push({ startMs: cursor, endMs: to });
  return gaps;
}

export const minutesOf = (list: Interval[]) =>
  Math.round(list.reduce((sum, i) => sum + (i.endMs - i.startMs), 0) / 60_000);

/**
 * The first box (other than `ownBoxId`) that starts before `endMs` and after `startMs`:
 * the box this work runs into. Used for the overlap warning (warning only, nothing moves).
 */
export function overlapAfter(boxes: PlanBox[], startMs: number, endMs: number, ownBoxId: string | null): PlanBox | null {
  return [...boxes]
    .filter((b) => b.id !== ownBoxId && b.startMs > startMs && b.startMs < endMs)
    .sort((a, b) => a.startMs - b.startMs)[0] ?? null;
}

/** "HH:MM" (24-hour) for a timestamp in a time zone. */
export function clock(ms: number, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
}
