/**
 * lib/callPause.ts — server only
 *
 * "Pause my check-ins until 9:30" — stored as ONE telegram_reminders row with a reserved label,
 * not a new table, so it needs no migration and reuses existing delivery:
 *   - active row with remind_at in the future  = calls + Telegram check-ins are paused
 *   - when remind_at arrives, the per-minute /api/cron/reminders job sends its message
 *     ("break's over, ready to get back to work?") to Telegram + the shared chat
 *   - deleting/deactivating the row (resume_calls, or "delete reminder") ends the pause early
 * The label must stay unique — '☕ Break over' is already the Pomodoro break ping.
 */

import { supabase } from '@/lib/supabase';

export const PAUSE_LABEL = '🎮 Back from break';

export interface CallPause { id: string; until: string; reason: string }

/** The pause in force right now, if any. */
export async function getActivePause(): Promise<CallPause | null> {
  const { data, error } = await supabase
    .from('telegram_reminders')
    .select('id, remind_at, message')
    .eq('label', PAUSE_LABEL)
    .eq('is_active', true)
    .gt('remind_at', new Date().toISOString())
    .order('remind_at', { ascending: false })
    .limit(1);
  if (error) throw new Error(error.message);
  const row = data?.[0];
  return row ? { id: String(row.id), until: row.remind_at, reason: reasonFrom(row.message) } : null;
}

/** A pause that ended within the last `withinMin` minutes — the welcome-back call uses it. */
export async function getRecentlyEndedPause(withinMin = 45): Promise<CallPause | null> {
  const now = Date.now();
  const { data } = await supabase
    .from('telegram_reminders')
    .select('id, remind_at, message')
    .eq('label', PAUSE_LABEL)
    .lte('remind_at', new Date(now).toISOString())
    .gte('remind_at', new Date(now - withinMin * 60_000).toISOString())
    .order('remind_at', { ascending: false })
    .limit(1);
  const row = data?.[0];
  return row ? { id: String(row.id), until: row.remind_at, reason: reasonFrom(row.message) } : null;
}

/** Replace any existing pause with a new one ending at `untilUtc`. */
export async function startPause(untilUtc: string, reason: string): Promise<void> {
  await endPause();
  const { error } = await supabase.from('telegram_reminders').insert({
    label: PAUSE_LABEL,
    message: pauseMessage(reason),
    remind_at: untilUtc,
    is_recurring: false,
    is_active: true,
  });
  if (error) throw new Error(error.message);
}

/** End every active pause now. Returns how many were ended. */
export async function endPause(): Promise<number> {
  const { data, error } = await supabase
    .from('telegram_reminders')
    .update({ is_active: false })
    .eq('label', PAUSE_LABEL)
    .eq('is_active', true)
    .select('id');
  if (error) throw new Error(error.message);
  return data?.length ?? 0;
}

// The reason lives inside the delivered message; keep these two in sync.
const REASON_PREFIX = 'Hope the ';
function pauseMessage(reason: string): string {
  return `${REASON_PREFIX}${reason} was good! Check-in calls are back on.\n\nReady to get back to work?`;
}
function reasonFrom(message: string): string {
  return message.startsWith(REASON_PREFIX) ? message.slice(REASON_PREFIX.length).split(' was good!')[0] : 'break';
}
