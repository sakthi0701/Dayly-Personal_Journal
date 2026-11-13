/**
 * /api/chat — the in-app Jarvis chat.
 *
 * Same brain and same conversation as the Telegram bot: messages run through runAgentPipeline
 * (tools included) and are stored in telegram_messages, so Telegram texts, scheduled check-ins,
 * voice-call recaps and in-app messages form ONE history that every channel reads.
 *
 * GET  → { messages: { id, role, content, created_at }[] }  (oldest first, up to 50 kept by saveHistory)
 * POST { message } → { response }
 */

import { NextResponse, after } from 'next/server';
import { supabase } from '@/lib/supabase';
import {
  runAgentPipeline, saveHistory, processJournalBackground, getISTDateTimeString,
} from '@/lib/telegram-agent/pipeline';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET() {
  const { data, error } = await supabase
    .from('telegram_messages')
    .select('id, role, content, created_at')
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) {
    console.error('[GET /api/chat]', error.message);
    return NextResponse.json({ error: 'Failed to load chat' }, { status: 500 });
  }
  return NextResponse.json({ messages: (data ?? []).reverse() });
}

export async function POST(request: Request) {
  const { message } = await request.json().catch(() => ({}));
  const text = typeof message === 'string' ? message.trim() : '';
  if (!text) return NextResponse.json({ error: 'Message is required' }, { status: 400 });

  try {
    const result = await runAgentPipeline(text, getISTDateTimeString());

    // Saved before replying (not in after()) so the next GET already shows both turns.
    // Sequential on purpose: parallel inserts can swap the order.
    await saveHistory('user', text);
    await saveHistory('assistant', result.response);

    if (result.journalEntryId) {
      const entryId = result.journalEntryId;
      after(() => processJournalBackground(entryId, text));
    }

    return NextResponse.json({ response: result.response });
  } catch (err) {
    console.error('[POST /api/chat]', err);
    return NextResponse.json({ error: 'Jarvis could not reply. Try again.' }, { status: 500 });
  }
}
