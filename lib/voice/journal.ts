/**
 * lib/voice/journal.ts — server only
 *
 * Data for the 11 pm end-of-day journal call and its 11:30 pm "missed you" fallback.
 */

import { supabase } from '@/lib/supabase';
import { getTodayISTWindow } from '@/lib/telegram-agent/executor';
import { stripHtml } from '@/lib/utils/text';

/** Header the call recap is saved under (api/voice/save). The 11:30 pm cron looks for it. */
export const JOURNAL_RECAP_HEADER = '[Voice journal call';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TEXT = 1500;

export interface JournalStatus {
  /**
   * The user started today's journal themselves in the app editor (Tiptap saves HTML).
   * Lines appended by Telegram or calls don't count: those create plain-text entries.
   */
  writtenInApp: boolean;
  todayText: string;
  /** Yesterday's journal — holds yesterday's "Plan for tomorrow" to check today against. */
  yesterdayText: string;
}

async function entriesBetween(start: string, end: string) {
  const { data, error } = await supabase
    .from('entries')
    .select('content')
    .gte('created_at', start)
    .lt('created_at', end)
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []).map((e) => String(e.content ?? ''));
}

/** Keep the END: that's where the latest lines (and yesterday's plan) are. */
function joinTail(contents: string[]): string {
  const text = contents.map((c) => (c.trimStart().startsWith('<') ? stripHtml(c) : c)).join('\n\n').trim();
  return text.length > MAX_TEXT ? `…${text.slice(-MAX_TEXT)}` : text;
}

export async function getJournalStatus(): Promise<JournalStatus> {
  const { start, end } = getTodayISTWindow();
  const yStart = new Date(new Date(start).getTime() - DAY_MS).toISOString();
  const [today, yesterday] = await Promise.all([entriesBetween(start, end), entriesBetween(yStart, start)]);
  return {
    writtenInApp: today.some((c) => c.trimStart().startsWith('<')),
    todayText: joinTail(today),
    yesterdayText: joinTail(yesterday),
  };
}

/** True if a journal call with the user speaking was saved today (IST). */
export async function journalCallHappenedToday(): Promise<boolean> {
  const { start, end } = getTodayISTWindow();
  const { data } = await supabase
    .from('telegram_messages')
    .select('id')
    .like('content', `${JOURNAL_RECAP_HEADER}%`)
    .gte('created_at', start)
    .lt('created_at', end)
    .limit(1);
  return (data?.length ?? 0) > 0;
}
