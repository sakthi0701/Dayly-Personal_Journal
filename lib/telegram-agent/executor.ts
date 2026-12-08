/**
 * lib/telegram-agent/executor.ts
 *
 * Executes tool calls from the Tier 1 router against Supabase.
 * Uses 70%+ fuzzy matching for habit/task name resolution.
 * All DB writes include IST-aware timestamps.
 */

import { supabase } from '@/lib/supabase';
import { DEFAULT_TIME_ZONE, dayWindow, todayStr } from '@/lib/utils/day';
import { earnCoins, updateUserStatsOnEntry } from '@/lib/gamification';
import { getUserStats } from '@/lib/gamification';
import { getRemoteTimer, isLive, elapsedSeconds, startRemoteTimer, endRemoteTimer } from '@/lib/remoteTimer';
import type { ToolName } from './tools';
import { startPause, endPause } from '@/lib/callPause';
import { rememberFact, forgetFact } from '@/lib/ai/jarvisMemory';

// ── Types ──────────────────────────────────────────────────────────────────────

export interface ToolCall {
  id: string;
  function: {
    name: ToolName;
    arguments: string; // JSON string
  };
}

export interface ToolResult {
  tool_call_id: string;
  tool_name: ToolName;
  success: boolean;
  data: Record<string, unknown>;
  /** Human-readable summary for the Tier 2 responder */
  summary: string;
}

// ── IST timestamp helper ───────────────────────────────────────────────────────

/** Returns the current IST date string for day-boundary queries */
export function getISTDateString(): string {
  // The user's day starts at 04:00 (lib/utils/day.ts) — a habit logged at 1 am belongs to the day that is ending.
  return todayStr(DEFAULT_TIME_ZONE); // YYYY-MM-DD
}

/** Converts a user-provided IST datetime string to a UTC ISO string for storage */
function istToUtc(istString: string): string {
  // istString is like "2026-10-05T14:00:00" — treat as IST (UTC+5:30)
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  // Parse the wall-clock time as UTC first ('Z'), THEN shift by IST. Plain `new Date(istString)` uses the
  // server's own timezone: correct on Vercel (UTC) but 5.5 h off on an IST machine, which made a local
  // pause_calls "end in the past". Don't drop the 'Z'.
  // A string that already carries a zone ("…+05:30") is absolute — don't shift it again.
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(istString)) return new Date(istString).toISOString();
  const wallClockAsUtc = new Date(`${istString}Z`);
  return new Date(wallClockAsUtc.getTime() - istOffsetMs).toISOString();
}

/** IST window for "today" — returns UTC ISO strings for Supabase range queries */
export function getTodayISTWindow(offsetDays = 0): { start: string; end: string } {
  // 04:00 → 04:00 IST, not midnight: see "The user's day" in lib/utils/day.ts. Do not revert.
  const { start, end } = dayWindow(DEFAULT_TIME_ZONE, offsetDays);
  return { start, end };
}

// ── Fuzzy matching ─────────────────────────────────────────────────────────────

/**
 * Dice coefficient similarity using character bigrams.
 * Returns 0.0–1.0. Threshold for auto-match: 0.70
 */
function similarity(a: string, b: string): number {
  const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
  const na = normalize(a);
  const nb = normalize(b);
  if (na === nb) return 1.0;
  if (na.includes(nb) || nb.includes(na)) return 0.85;

  const bigrams = (s: string): Set<string> => {
    const bg = new Set<string>();
    for (let i = 0; i < s.length - 1; i++) bg.add(s.slice(i, i + 2));
    return bg;
  };
  const ba = bigrams(na);
  const bb = bigrams(nb);
  const intersection = [...ba].filter((x) => bb.has(x)).length;
  const union = ba.size + bb.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function bestMatch<T extends { name?: string; title?: string; label?: string }>(
  query: string,
  items: T[],
  threshold = 0.70
): T | null {
  let best: T | null = null;
  let bestScore = threshold - 0.001;
  for (const item of items) {
    const name = item.name ?? item.title ?? item.label ?? '';
    const score = similarity(query, name);
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

// ── Tool implementations ───────────────────────────────────────────────────────

async function execLogHabit(args: { habit_name: string; status: 'success' | 'failed' | 'skipped' }): Promise<ToolResult['data'] & { summary: string }> {
  // habit_logs.logged_at is a DATE column: use the IST calendar date, never a UTC
  // timestamp (it truncates to the UTC day, filing pre-05:30 IST logs under yesterday,
  // which the weekly habit penalty then counts as a miss). Do not revert.
  const today = getISTDateString();

  // Fetch all habits for fuzzy matching
  const { data: habits } = await supabase.from('habits').select('id, name, icon');
  if (!habits?.length) return { matched: false, summary: 'No habits found in the app.' };

  const match = bestMatch(args.habit_name, habits);
  if (!match) {
    return {
      matched: false,
      queried: args.habit_name,
      summary: `Could not find a habit matching "${args.habit_name}" with 70%+ confidence.`,
    };
  }

  // Check if already logged today
  const { data: existing } = await supabase
    .from('habit_logs')
    .select('id, status')
    .eq('habit_id', match.id)
    .eq('logged_at', today)
    .limit(1);

  if (existing?.length) {
    return {
      matched: true,
      habit_name: match.name,
      status: args.status,
      already_logged: true,
      previous_status: existing[0].status,
      summary: `"${match.icon} ${match.name}" was already logged today as ${existing[0].status}.`,
    };
  }

  const { error } = await supabase.from('habit_logs').insert({
    habit_id: match.id,
    status: args.status,
    logged_at: today,
  });

  if (error) throw new Error(error.message);

  return {
    matched: true,
    habit_name: match.name,
    habit_icon: match.icon,
    status: args.status,
    summary: `Logged "${match.icon ?? '✨'} ${match.name}" as ${args.status} today.`,
  };
}

async function execCompleteTask(args: { task_name: string }): Promise<ToolResult['data'] & { summary: string }> {
  const { data: tasks } = await supabase
    .from('tasks')
    .select('id, title, elapsed_pomodoros, estimated_pomodoros')
    .in('status', ['todo', 'in-progress'])
    .is('parent_task_id', null);

  const match = bestMatch(args.task_name, tasks ?? []);
  if (!match) {
    return {
      matched: false,
      summary: `Could not find a task matching "${args.task_name}".`,
    };
  }

  await supabase.from('tasks').update({ status: 'done' }).eq('id', match.id);
  // Same +20 as finishing the task in the app (PATCH /api/tasks/[id]). Tasks finished through
  // Jarvis/Telegram/voice used to pay nothing — keep this in step with that route.
  await earnCoins(20, `Completed task: ${match.title}`);

  return {
    matched: true,
    task_title: match.title,
    pomodoros: `${match.elapsed_pomodoros ?? 0}/${match.estimated_pomodoros ?? '?'}`,
    summary: `Task "${match.title}" marked as done (${match.elapsed_pomodoros ?? 0}/${match.estimated_pomodoros ?? '?'} 🍅).`,
  };
}

async function execCompletePressureTask(args: { task_name: string }): Promise<ToolResult['data'] & { summary: string }> {
  const { data: tasks } = await supabase
    .from('pressure_tasks')
    .select('id, title, priority, deadline')
    .in('status', ['todo', 'snoozed']);

  const match = bestMatch(args.task_name, tasks ?? []);
  if (!match) {
    // Fallback: try regular tasks
    return execCompleteTask(args);
  }

  await supabase.from('pressure_tasks').update({ status: 'done' }).eq('id', match.id);
  // Same payout as PATCH /api/pressure-tasks/[id]: 20 on time, 8 late or without a deadline.
  const onTime = !!match.deadline && Date.now() <= new Date(match.deadline).getTime();
  await earnCoins(onTime ? 20 : 8, `${match.deadline ? (onTime ? 'On-time' : 'Late') + ' pressure' : 'Pressure'} task: ${match.title}`);

  return {
    matched: true,
    task_title: match.title,
    summary: `Pressure task "${match.title}" marked as done! ✅`,
  };
}

async function execAddTask(args: { title: string; notes?: string; due_date?: string; priority?: string }): Promise<ToolResult['data'] & { summary: string }> {
  const { data: lastTask } = await supabase
    .from('tasks')
    .select('position')
    .is('parent_task_id', null)
    .order('position', { ascending: false })
    .limit(1)
    .single();

  const position = (lastTask?.position ?? -1) + 1;

  const { data: task, error } = await supabase
    .from('tasks')
    .insert({
      title: args.title.trim(),
      notes: args.notes?.trim() || null,
      priority: args.priority ?? 'none',
      due_date: args.due_date ?? null,
      position,
    })
    .select('id, title')
    .single();

  if (error) throw new Error(error.message);

  return {
    task_title: task.title,
    due_date: args.due_date ?? null,
    priority: args.priority ?? 'none',
    summary: `Task "${task.title}" added${args.due_date ? ` (due ${args.due_date})` : ''}${args.notes?.trim() ? ' with notes' : ''}.`,
  };
}

// ── Edits (voice-call tools; status changes go through complete_* instead) ─────

async function execUpdateTask(args: {
  task_name: string; new_title?: string; notes?: string; notes_mode?: 'append' | 'replace';
  due_date?: string; priority?: string; estimated_pomodoros?: number;
}): Promise<ToolResult['data'] & { summary: string }> {
  const { data: tasks } = await supabase
    .from('tasks')
    .select('id, title, notes')
    .in('status', ['todo', 'in-progress'])
    .is('parent_task_id', null);

  const match = bestMatch(args.task_name, tasks ?? []);
  if (!match) return { matched: false, summary: `Could not find an open task matching "${args.task_name}".` };

  const updates: Record<string, unknown> = {};
  const changed: string[] = [];
  if (args.new_title?.trim()) { updates.title = args.new_title.trim(); changed.push(`renamed to "${updates.title}"`); }
  if (args.notes?.trim()) {
    const note = args.notes.trim();
    const existing = (match.notes ?? '').trim();
    // Default is append: never silently wipe notes the user wrote in the app
    updates.notes = args.notes_mode === 'replace' || !existing ? note : `${existing}\n\n${note}`;
    changed.push(args.notes_mode === 'replace' ? 'notes rewritten' : 'notes added');
  }
  if (args.due_date) { updates.due_date = args.due_date; changed.push(`due ${args.due_date}`); }
  if (args.priority) { updates.priority = args.priority; changed.push(`priority ${args.priority}`); }
  if (args.estimated_pomodoros) { updates.estimated_pomodoros = args.estimated_pomodoros; changed.push(`${args.estimated_pomodoros} pomodoros`); }

  if (!changed.length) return { matched: true, summary: `Nothing to change on "${match.title}".` };
  const { error } = await supabase.from('tasks').update(updates).eq('id', match.id);
  if (error) throw new Error(error.message);
  return { matched: true, task_title: match.title, summary: `Task "${match.title}" updated: ${changed.join(', ')}.` };
}

async function execUpdatePressureTask(args: {
  task_name: string; new_title?: string; deadline?: string; priority?: number; estimated_minutes?: number;
}): Promise<ToolResult['data'] & { summary: string }> {
  const { data: tasks } = await supabase
    .from('pressure_tasks')
    .select('id, title')
    .in('status', ['todo', 'snoozed']);

  const match = bestMatch(args.task_name, tasks ?? []);
  if (!match) return { matched: false, summary: `Could not find an open pressure task matching "${args.task_name}".` };

  const updates: Record<string, unknown> = {};
  const changed: string[] = [];
  if (args.new_title?.trim()) { updates.title = args.new_title.trim(); changed.push(`renamed to "${updates.title}"`); }
  if (args.deadline) { updates.deadline = args.deadline; changed.push(`deadline ${args.deadline}`); }
  if (args.priority) { updates.priority = args.priority; changed.push(`priority ${args.priority}`); }
  if (args.estimated_minutes) { updates.estimated_minutes = args.estimated_minutes; changed.push(`~${args.estimated_minutes} min`); }

  if (!changed.length) return { matched: true, summary: `Nothing to change on "${match.title}".` };
  const { error } = await supabase.from('pressure_tasks').update(updates).eq('id', match.id);
  if (error) throw new Error(error.message);
  return { matched: true, task_title: match.title, summary: `Pressure task "${match.title}" updated: ${changed.join(', ')}.` };
}

async function execUpdateGoal(args: { goal_name: string; new_title?: string; deadline?: string }): Promise<ToolResult['data'] & { summary: string }> {
  const { data: goals } = await supabase.from('goals').select('id, title').neq('status', 'completed');

  const match = bestMatch(args.goal_name, goals ?? []);
  if (!match) return { matched: false, summary: `Could not find an active goal matching "${args.goal_name}".` };

  const updates: Record<string, unknown> = {};
  const changed: string[] = [];
  if (args.new_title?.trim()) { updates.title = args.new_title.trim(); changed.push(`renamed to "${updates.title}"`); }
  if (args.deadline) { updates.deadline = args.deadline; changed.push(`deadline ${args.deadline}`); }

  if (!changed.length) return { matched: true, summary: `Nothing to change on goal "${match.title}".` };
  const { error } = await supabase.from('goals').update(updates).eq('id', match.id);
  if (error) throw new Error(error.message);
  return { matched: true, goal_title: match.title, summary: `Goal "${match.title}" updated: ${changed.join(', ')}.` };
}

async function execAddPressureTask(args: { title: string; deadline?: string; priority?: number }): Promise<ToolResult['data'] & { summary: string }> {
  const { data: task, error } = await supabase
    .from('pressure_tasks')
    .insert({
      title: args.title.trim(),
      priority: args.priority ?? 2,
      deadline: args.deadline ?? null,
      status: 'todo',
    })
    .select('id, title')
    .single();

  if (error) throw new Error(error.message);

  return {
    task_title: task.title,
    deadline: args.deadline ?? null,
    summary: `Pressure task "${task.title}" added${args.deadline ? ` (deadline: ${args.deadline})` : ''}.`,
  };
}

async function execLogHabits(args: { habits: Array<{ habit_name: string; status: 'success' | 'failed' | 'skipped' }> }) {
  const summaries: string[] = [];
  const results = [];
  for (const h of args.habits) {
    const res = await execLogHabit(h);
    summaries.push(res.summary);
    results.push(res);
  }
  return { results, summary: summaries.join(' | ') };
}

async function execCompleteTasks(args: { tasks: Array<{ task_name: string }> }) {
  const summaries: string[] = [];
  const results = [];
  for (const t of args.tasks) {
    const res = await execCompleteTask(t);
    summaries.push(res.summary);
    results.push(res);
  }
  return { results, summary: summaries.join(' | ') };
}

async function execCompletePressureTasks(args: { tasks: Array<{ task_name: string }> }) {
  const summaries: string[] = [];
  const results = [];
  for (const t of args.tasks) {
    const res = await execCompletePressureTask(t);
    summaries.push(res.summary);
    results.push(res);
  }
  return { results, summary: summaries.join(' | ') };
}

async function execAddTasks(args: { tasks: Array<{ title: string; due_date?: string; priority?: string }> }) {
  const summaries: string[] = [];
  const results = [];
  for (const t of args.tasks) {
    const res = await execAddTask(t);
    summaries.push(res.summary);
    results.push(res);
  }
  return { results, summary: summaries.join(' | ') };
}

async function execAddPressureTasks(args: { tasks: Array<{ title: string; deadline?: string; priority?: number }> }) {
  const summaries: string[] = [];
  const results = [];
  for (const t of args.tasks) {
    const res = await execAddPressureTask(t);
    summaries.push(res.summary);
    results.push(res);
  }
  return { results, summary: summaries.join(' | ') };
}

async function execGetStats(): Promise<ToolResult['data'] & { summary: string }> {
  const stats = await getUserStats();
  if (!stats) return { summary: 'Could not fetch stats.' };

  const { start, end } = getTodayISTWindow();

  const { data: todayBlocks } = await supabase
    .from('time_blocks')
    .select('duration, completed')
    .gte('created_at', start)
    .lt('created_at', end);

  const todayMins = Math.round(
    (todayBlocks ?? []).filter((b) => b.completed && b.duration > 0).reduce((s, b) => s + b.duration, 0) / 60
  );

  return {
    coins: stats.coins,
    streak_days: stats.streak_days ?? 0,
    focus_today_mins: todayMins,
    summary: `${stats.coins} coins | ${stats.streak_days ?? 0}-day streak | ${todayMins}min focus today.`,
  };
}

// ── Journal read-back ──────────────────────────────────────────────────────────

/** Telegram caps a message at 4096 chars; leave room for the header. */
const JOURNAL_REPLY_MAX_CHARS = 3500;

/** Entry content → readable text, keeping paragraph breaks (app entries are Tiptap HTML). */
function entryToText(content: string): string {
  if (!content.trimStart().startsWith('<')) return content.trim();
  return content
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|h[1-6]|li|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
}

async function execReadJournal(args: { date?: string }): Promise<ToolResult['data'] & { summary: string }> {
  const date = args.date && /^\d{4}-\d{2}-\d{2}$/.test(args.date) ? args.date : getISTDateString();
  const start = new Date(`${date}T00:00:00+05:30`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);

  const { data: entries, error } = await supabase
    .from('entries')
    .select('content, created_at')
    .gte('created_at', start.toISOString())
    .lt('created_at', end.toISOString())
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message);

  const label = date === getISTDateString()
    ? 'Today'
    : start.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' });
  const texts = (entries ?? []).map((e) => entryToText(e.content ?? '')).filter(Boolean);
  if (texts.length === 0) {
    return { date, found: false, text: '', label, summary: `No journal entries for ${label}.` };
  }

  let text = texts.join('\n\n———\n\n');
  if (text.length > JOURNAL_REPLY_MAX_CHARS) text = `${text.slice(0, JOURNAL_REPLY_MAX_CHARS)}…\n\n_(truncated — open Dayly for the full entry)_`;
  return { date, found: true, text, label, summary: `Read ${texts.length} journal entr${texts.length === 1 ? 'y' : 'ies'} for ${label}.` };
}

// ── Timers (shown live in the app via lib/remoteTimer.ts) ──────────────────────

const MAX_TIMER_MINUTES = 180;

function clampMinutes(raw: unknown, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(MAX_TIMER_MINUTES, Math.round(n));
}

/** Returns a "busy" result if a Telegram-started timer is still running, else null. */
async function runningTimerConflict(): Promise<(ToolResult['data'] & { summary: string }) | null> {
  const current = await getRemoteTimer();
  if (!isLive(current)) return null;
  const minsLeft = Math.ceil((current.duration_seconds - elapsedSeconds(current)) / 60);
  const what = current.kind === 'focus' ? `focus session${current.task_title ? ` on "${current.task_title}"` : ''}` : 'break';
  return {
    started: false,
    already_running: true,
    summary: `Not started: a ${what} is already running (${minsLeft} min left). The user must stop it first ("stop the timer").`,
  };
}

async function execStartFocusTimer(args: { minutes?: number; focus_on?: string }): Promise<ToolResult['data'] & { summary: string }> {
  const minutes = clampMinutes(args.minutes, 25);
  const focusOn = args.focus_on?.trim();

  // The user asked to always be asked what the session is for — pipeline.ts replies
  // with the question and the next message completes the call. Don't auto-fill this.
  if (!focusOn) {
    return { started: false, needs_focus_on: true, minutes, summary: `Need to know what the user is focusing on before starting the ${minutes}-min timer.` };
  }

  const conflict = await runningTimerConflict();
  if (conflict) return conflict;

  // Link to an existing task when the label matches one (counts its pomodoros); otherwise free-text label
  const [{ data: tasks }, { data: pressure }] = await Promise.all([
    supabase.from('tasks').select('id, title').in('status', ['todo', 'in-progress']).is('parent_task_id', null),
    supabase.from('pressure_tasks').select('id, title').in('status', ['todo', 'snoozed']),
  ]);
  const taskMatch = bestMatch(focusOn, tasks ?? []);
  const pressureMatch = taskMatch ? null : bestMatch(focusOn, pressure ?? []);
  const linked = taskMatch ?? pressureMatch;

  const timer = await startRemoteTimer({
    kind: 'focus',
    minutes,
    taskId: linked?.id ?? null,
    taskIsPressure: !!pressureMatch,
    taskTitle: linked?.title ?? focusOn,
  });

  const endsAt = new Date(new Date(timer.started_at).getTime() + minutes * 60_000)
    .toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true });
  const filters = timer.not_to_do.length > 0 ? timer.not_to_do.map((n) => `${n.emoji} ${n.label}`).join(', ') : 'none set';

  return {
    started: true,
    minutes,
    focus_on: timer.task_title,
    linked_task: linked ? linked.title : null,
    ends_at_ist: endsAt,
    not_to_dos: timer.not_to_do.map((n) => n.label),
    summary: `Focus timer started: ${minutes} min on "${timer.task_title}"${linked ? ' (linked to task)' : ''}, ends ${endsAt} IST. Not-to-dos: ${filters}. Strict mode off. It's running in the app.`,
  };
}

async function execStartBreakTimer(args: { minutes?: number }): Promise<ToolResult['data'] & { summary: string }> {
  const minutes = clampMinutes(args.minutes, 5);
  const conflict = await runningTimerConflict();
  if (conflict) return conflict;

  const timer = await startRemoteTimer({ kind: 'break', minutes });
  const endsAt = new Date(new Date(timer.started_at).getTime() + minutes * 60_000)
    .toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true });
  return { started: true, minutes, ends_at_ist: endsAt, summary: `Break timer started: ${minutes} min, ends ${endsAt} IST. Running in the app.` };
}

async function execStopTimer(): Promise<ToolResult['data'] & { summary: string }> {
  const current = await getRemoteTimer();
  if (!isLive(current)) {
    return { stopped: false, summary: 'No Telegram-started timer is running (timers started inside the app can only be stopped there).' };
  }
  const minsDone = Math.floor(elapsedSeconds(current) / 60);
  await endRemoteTimer({ sessionId: current.session_id, source: 'bot' });
  const what = current.kind === 'focus' ? `Focus session${current.task_title ? ` on "${current.task_title}"` : ''}` : 'Break';
  return { stopped: true, kind: current.kind, minutes_done: minsDone, summary: `${what} stopped after ${minsDone} min.` };
}

async function execSetReminder(args: {
  label: string;
  message: string;
  remind_at_ist: string;
  is_recurring?: boolean;
  recur_every_minutes?: number;
}): Promise<ToolResult['data'] & { summary: string }> {
  const remindAtUtc = istToUtc(args.remind_at_ist);

  const { data, error } = await supabase
    .from('telegram_reminders')
    .insert({
      label: args.label,
      message: args.message,
      remind_at: remindAtUtc,
      is_recurring: args.is_recurring ?? false,
      recur_every_minutes: args.recur_every_minutes ?? null,
    })
    .select('id, label, remind_at')
    .single();

  if (error) throw new Error(error.message);

  const recurrenceStr = args.is_recurring && args.recur_every_minutes
    ? ` (repeating every ${args.recur_every_minutes === 1440 ? 'day' : args.recur_every_minutes === 10080 ? 'week' : `${args.recur_every_minutes} min`})`
    : '';

  return {
    id: data.id,
    label: data.label,
    remind_at_ist: args.remind_at_ist,
    is_recurring: args.is_recurring ?? false,
    summary: `Reminder "${args.label}" set for ${args.remind_at_ist} IST${recurrenceStr}.`,
  };
}

async function execPauseCalls(args: { until_ist: string; reason?: string }): Promise<ToolResult['data'] & { summary: string }> {
  const untilUtc = istToUtc(args.until_ist);
  const until = new Date(untilUtc).getTime();
  const now = Date.now();
  // Guard the router's time maths: a pause must end in the future and within a day
  if (!Number.isFinite(until) || until <= now) {
    return { paused: false, summary: `Not paused: ${args.until_ist} IST is not in the future. Ask until when.` };
  }
  if (until - now > 24 * 3_600_000) {
    return { paused: false, summary: 'Not paused: breaks longer than 24 hours are not supported. Ask for a time today.' };
  }
  const reason = (args.reason ?? '').trim() || 'break';
  await startPause(untilUtc, reason);
  const time = new Date(untilUtc).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true });
  return { paused: true, until_ist: args.until_ist, reason, summary: `Check-in calls paused until ${time} (${reason}). Deadline alerts stay on.` };
}

async function execResumeCalls(): Promise<ToolResult['data'] & { summary: string }> {
  const ended = await endPause();
  return { resumed: ended > 0, summary: ended > 0 ? 'Calls are back on.' : 'Calls were not paused.' };
}

async function execListReminders(): Promise<ToolResult['data'] & { summary: string }> {
  const { data: reminders } = await supabase
    .from('telegram_reminders')
    .select('id, label, message, remind_at, is_recurring, recur_every_minutes')
    .eq('is_active', true)
    .order('remind_at', { ascending: true })
    .limit(10);

  if (!reminders?.length) return { count: 0, summary: 'No active reminders.' };

  const list = reminders.map((r) => {
    const istDate = new Date(r.remind_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'short', timeStyle: 'short' });
    const recur = r.is_recurring && r.recur_every_minutes
      ? ` (every ${r.recur_every_minutes === 1440 ? 'day' : r.recur_every_minutes === 10080 ? 'week' : `${r.recur_every_minutes}m`})`
      : '';
    return { label: r.label, message: r.message, fire_at: istDate + recur };
  });

  return {
    count: list.length,
    reminders: list,
    summary: `${list.length} active reminder(s): ${list.map((r) => `"${r.label}" at ${r.fire_at}`).join('; ')}.`,
  };
}

async function execDeleteReminder(args: { label: string }): Promise<ToolResult['data'] & { summary: string }> {
  const { data: reminders } = await supabase
    .from('telegram_reminders')
    .select('id, label')
    .eq('is_active', true);

  const match = bestMatch(args.label, reminders ?? []);
  if (!match) {
    return { matched: false, summary: `No active reminder matching "${args.label}".` };
  }

  await supabase.from('telegram_reminders').update({ is_active: false }).eq('id', match.id);

  return {
    matched: true,
    label: match.label,
    summary: `Reminder "${match.label}" deleted.`,
  };
}

// ── Main executor ──────────────────────────────────────────────────────────────

export async function executeTools(toolCalls: ToolCall[]): Promise<ToolResult[]> {
  const results: ToolResult[] = [];

  for (const call of toolCalls) {
    const name = call.function.name;
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(call.function.arguments);
    } catch {
      results.push({
        tool_call_id: call.id,
        tool_name: name,
        success: false,
        data: {},
        summary: `Failed to parse arguments for ${name}.`,
      });
      continue;
    }

    try {
      let data: ToolResult['data'] & { summary: string };

      switch (name) {
        case 'log_habits':
          data = await execLogHabits(args as Parameters<typeof execLogHabits>[0]);
          break;
        case 'complete_tasks':
          data = await execCompleteTasks(args as Parameters<typeof execCompleteTasks>[0]);
          break;
        case 'complete_pressure_tasks':
          data = await execCompletePressureTasks(args as Parameters<typeof execCompletePressureTasks>[0]);
          break;
        case 'add_tasks':
          data = await execAddTasks(args as Parameters<typeof execAddTasks>[0]);
          break;
        case 'add_pressure_tasks':
          data = await execAddPressureTasks(args as Parameters<typeof execAddPressureTasks>[0]);
          break;
        case 'log_journal':
          // Journal content is returned to pipeline.ts which handles the Mem0 + embedding flow
          data = { content: args.content, summary: `Journal logged: "${String(args.content).slice(0, 60)}..."` };
          break;
        case 'get_stats':
          data = await execGetStats();
          break;
        case 'set_reminder':
          data = await execSetReminder(args as Parameters<typeof execSetReminder>[0]);
          break;
        case 'list_reminders':
          data = await execListReminders();
          break;
        case 'pause_calls':
          data = await execPauseCalls(args as Parameters<typeof execPauseCalls>[0]);
          break;
        case 'resume_calls':
          data = await execResumeCalls();
          break;
        case 'remember_fact': {
          const fact = String((args as { fact?: string }).fact ?? '');
          const r = await rememberFact(fact);
          data = { ...r, fact, summary: r.saved ? `Remembered: "${fact}"` : r.duplicate ? 'Already knew that.' : 'Nothing to remember.' };
          break;
        }
        case 'forget_fact': {
          const gone = await forgetFact(String((args as { hint?: string }).hint ?? ''));
          data = { forgotten: gone, summary: gone ? `Forgot: "${gone}"` : 'No saved fact matched — nothing forgotten.' };
          break;
        }
        case 'delete_reminder':
          data = await execDeleteReminder(args as Parameters<typeof execDeleteReminder>[0]);
          break;
        case 'start_focus_timer':
          data = await execStartFocusTimer(args as Parameters<typeof execStartFocusTimer>[0]);
          break;
        case 'start_break_timer':
          data = await execStartBreakTimer(args as Parameters<typeof execStartBreakTimer>[0]);
          break;
        case 'stop_timer':
          data = await execStopTimer();
          break;
        case 'read_journal':
          data = await execReadJournal(args as Parameters<typeof execReadJournal>[0]);
          break;
        case 'update_task':
          data = await execUpdateTask(args as Parameters<typeof execUpdateTask>[0]);
          break;
        case 'update_pressure_task':
          data = await execUpdatePressureTask(args as Parameters<typeof execUpdatePressureTask>[0]);
          break;
        case 'update_goal':
          data = await execUpdateGoal(args as Parameters<typeof execUpdateGoal>[0]);
          break;
        default:
          data = { summary: `Unknown tool: ${name}` };
      }

      const { summary, ...rest } = data;
      results.push({ tool_call_id: call.id, tool_name: name, success: true, data: rest, summary });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[Executor] Tool ${name} failed:`, err);
      results.push({
        tool_call_id: call.id,
        tool_name: name,
        success: false,
        data: {},
        summary: `Tool ${name} failed: ${msg}`,
      });
    }
  }

  return results;
}

// ── Context snapshot (injected into Tier 1 system prompt) ─────────────────────

export interface ActiveSnapshot {
  habitsRemaining: string[];
  habitsCompleted: string[];
  topTasks: string[];
  topPressure: string[];
}

export async function buildActiveSnapshot(): Promise<ActiveSnapshot> {
  const { start, end } = getTodayISTWindow();
  const today = getISTDateString();

  const [habitsRes, logsRes, tasksRes, pressureRes] = await Promise.all([
    supabase.from('habits').select('id, name, icon, habit_type').limit(20),
    supabase.from('habit_logs').select('habit_id, status').gte('logged_at', start).lt('logged_at', end),
    supabase.from('tasks').select('title, priority, status').in('status', ['todo', 'in-progress']).is('parent_task_id', null).order('priority', { ascending: false }).limit(5),
    supabase.from('pressure_tasks').select('title, priority, deadline, status').in('status', ['todo', 'snoozed']).order('priority', { ascending: true }).limit(5),
  ]);

  const doneToday = new Set((logsRes.data ?? []).filter((l) => l.status === 'success').map((l) => l.habit_id));
  const habits = habitsRes.data ?? [];

  const formatHabit = (h: any) => `${h.habit_type === 'bad' ? '[BAD]' : '[GOOD]'} ${h.icon ?? '✨'} ${h.name}`;

  const habitsCompleted = habits.filter((h) => doneToday.has(h.id)).map(formatHabit);
  const habitsRemaining = habits.filter((h) => !doneToday.has(h.id)).map(formatHabit);

  const topTasks = (tasksRes.data ?? []).map((t) => `"${t.title}" (${t.status})`);
  const topPressure = (pressureRes.data ?? []).map((t) => {
    const urgency = t.priority <= 1 ? '🔴' : t.priority <= 2 ? '🟠' : '🟡';
    // Timestamped deadlines include the time, so "you have the standup at 10 pm" is possible when they take a break
    const deadline = t.deadline
      ? ` due ${new Date(t.deadline).toLocaleString('en-IN', {
          timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short',
          ...(t.deadline.length > 10 ? { hour: 'numeric', minute: '2-digit', hour12: true } : {}),
        })}`
      : '';
    return `${urgency} "${t.title}"${deadline}`;
  });

  return { habitsRemaining, habitsCompleted, topTasks, topPressure };
}
