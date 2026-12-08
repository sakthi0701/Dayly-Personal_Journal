/**
 * lib/plan/day.ts — server-side read of one user day for the Day Plan calendar.
 * Used by GET /api/plan/day (calendar + debug view) and the Jarvis check-ins (checkin.ts).
 * Includes Google Calendar events when GOOGLE_CALENDAR_ICS_URL is set (lib/plan/googleCalendar.ts).
 * Rules live in lib/plan/shared.ts. Needs supabase/day_plan.sql applied.
 */

import { supabase } from '@/lib/supabase';
import { addDays, dayStartMs, todayStr } from '@/lib/utils/day';
import {
  DAY_MINUTES, GAP_REPORT_MIN, matchBoxes, minutesOf, toSittings, unaccountedIntervals,
  type BoxView, type Interval, type PlanBox, type Session, type Sitting,
} from './shared';
import { calendarEvents, type CalendarEvent } from './googleCalendar';

/** Same rule as Today's Board: an open block older than this is a stale tab, not a running timer. */
const RUNNING_WINDOW_MS = 3 * 3_600_000;

export interface TrayTask {
  id: string;
  title: string;
  parentTitle: string | null;
  /** Minutes the box should take: what is left of the estimate (at least 5). */
  minutes: number;
  dueDate: string | null;
}

export interface DayPlanData {
  day: string;
  timeZone: string;
  dayStartMs: number;
  nowMs: number;
  boxes: BoxView[];
  sittings: Sitting[];
  breaks: Interval[];
  /** Google Calendar events (read-only); empty when GOOGLE_CALENDAR_ICS_URL is not set. */
  events: CalendarEvent[];
  eventsError: string | null;
  tray: TrayTask[];
  unaccounted: { minutes: number; gaps: Interval[] };
}

interface TaskRow {
  id: string;
  title: string;
  status: string;
  due_date: string | null;
  parent_task_id: string | null;
  estimated_minutes: number | null;
  elapsed_minutes: number | null;
}

const fail = (what: string, message: string) =>
  new Error(`${what} failed (apply supabase/day_plan.sql?): ${message}`);

export function remainingMinutes(t: Pick<TaskRow, 'estimated_minutes' | 'elapsed_minutes'>): number {
  const est = t.estimated_minutes ?? 25;
  return Math.max(5, est - (t.elapsed_minutes ?? 0));
}

/** `day` defaults to the user's current day (04:00-based). `freshCalendar` re-reads Google now. */
export async function loadDayPlan(
  timeZone: string, now: Date = new Date(), day: string = todayStr(timeZone, now), freshCalendar = false,
): Promise<DayPlanData> {
  const nowMs = now.getTime();
  const startMs = dayStartMs(day, timeZone);
  const start = new Date(startMs).toISOString();
  const end = new Date(dayStartMs(addDays(day, 1), timeZone)).toISOString();

  const [plansRes, blocksRes, breaksRes, tasksRes, calendar] = await Promise.all([
    supabase.from('plan_blocks').select('id, task_id, planned_start, planned_minutes')
      .gte('planned_start', start).lt('planned_start', end),
    supabase.from('time_blocks').select('id, task_id, start_time, end_time, created_at, completed')
      .gte('created_at', start).lt('created_at', end),
    supabase.from('focus_breaks').select('started_at, ends_at').gte('started_at', start).lt('started_at', end),
    // Small single-user table: read it whole to know titles, parents and which tasks have subtasks.
    supabase.from('tasks').select('id, title, status, due_date, parent_task_id, estimated_minutes, elapsed_minutes'),
    calendarEvents(startMs, Date.parse(end), freshCalendar),
  ]);
  if (plansRes.error) throw fail('Reading plan boxes', plansRes.error.message);
  if (blocksRes.error) throw fail('Reading sessions', blocksRes.error.message);
  if (breaksRes.error) throw fail('Reading breaks', breaksRes.error.message);
  if (tasksRes.error) throw fail('Reading tasks', tasksRes.error.message);

  const tasks = (tasksRes.data ?? []) as TaskRow[];
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const parentTitle = (t: TaskRow | undefined) => (t?.parent_task_id ? taskById.get(t.parent_task_id)?.title ?? null : null);

  // Sessions: titles from the task, else from the session review (sidekick/Telegram sessions store task_id = null).
  const blocks = (blocksRes.data ?? []) as { id: string; task_id: string | null; start_time: string | null; end_time: string | null; created_at: string; completed: boolean | null }[];
  const untitled = blocks.filter((b) => !b.task_id || !taskById.has(b.task_id)).map((b) => b.id);
  const reviewTitles = new Map<string, string>();
  if (untitled.length) {
    const { data } = await supabase.from('session_reviews').select('time_block_id, task_title').in('time_block_id', untitled);
    for (const r of data ?? []) if (r.task_title) reviewTitles.set(r.time_block_id, r.task_title);
  }

  const sessions: Session[] = [];
  for (const b of blocks) {
    const s = Date.parse(b.start_time ?? b.created_at);
    const running = !b.end_time && !b.completed && nowMs - s < RUNNING_WINDOW_MS;
    if (!b.end_time && !running) continue; // left open in an old tab: no reliable end, not counted
    const task = b.task_id ? taskById.get(b.task_id) : undefined;
    sessions.push({
      id: b.id,
      taskId: task?.id ?? null,
      title: task?.title ?? reviewTitles.get(b.id) ?? 'Free focus',
      startMs: s,
      endMs: running ? nowMs : Date.parse(b.end_time as string),
      running,
      completed: !!b.completed,
    });
  }
  const sittings = toSittings(sessions);

  const boxes: PlanBox[] = (plansRes.data ?? []).map((p) => {
    const task = taskById.get(p.task_id);
    return {
      id: p.id,
      taskId: p.task_id,
      title: task?.title ?? 'Deleted task',
      parentTitle: parentTitle(task),
      startMs: Date.parse(p.planned_start),
      minutes: p.planned_minutes,
    };
  });
  const boxViews = matchBoxes(boxes, sittings, nowMs);

  const breaks: Interval[] = (breaksRes.data ?? []).map((b) => ({
    startMs: Date.parse(b.started_at),
    endMs: Math.min(Date.parse(b.ends_at), nowMs),
  }));

  // Tray: open leaf tasks (no subtasks, so time is never counted twice) without a box today,
  // due today / overdue / undated. Parents with subtasks are planned through their subtasks.
  const hasChildren = new Set(tasks.map((t) => t.parent_task_id).filter(Boolean) as string[]);
  const boxedTaskIds = new Set(boxes.map((b) => b.taskId));
  const tray: TrayTask[] = tasks
    .filter((t) => t.status !== 'done' && !hasChildren.has(t.id) && !boxedTaskIds.has(t.id))
    .filter((t) => !t.due_date || t.due_date.slice(0, 10) <= day)
    .filter((t) => !t.parent_task_id || taskById.get(t.parent_task_id)?.status !== 'done')
    .sort((a, b) => (a.due_date ? 0 : 1) - (b.due_date ? 0 : 1) || (a.due_date ?? '').localeCompare(b.due_date ?? '') || a.title.localeCompare(b.title))
    .map((t) => ({ id: t.id, title: t.title, parentTitle: parentTitle(t), minutes: remainingMinutes(t), dueDate: t.due_date?.slice(0, 10) ?? null }));

  // Google events (gym, dinner, meetings) are accounted for, so they don't count as unaccounted
  // time (user-requested). Don't drop calendar.events from this list.
  const accounted: Interval[] = [...sittings, ...breaks, ...calendar.events];
  const gaps = unaccountedIntervals(startMs, Math.min(nowMs, startMs + DAY_MINUTES * 60_000), accounted);

  return {
    day,
    timeZone,
    dayStartMs: startMs,
    nowMs,
    boxes: boxViews,
    sittings,
    breaks,
    events: calendar.events,
    eventsError: calendar.error,
    tray,
    unaccounted: { minutes: minutesOf(gaps), gaps: gaps.filter((g) => g.endMs - g.startMs >= GAP_REPORT_MIN * 60_000) },
  };
}
