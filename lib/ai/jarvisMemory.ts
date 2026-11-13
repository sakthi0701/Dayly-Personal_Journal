/**
 * lib/ai/jarvisMemory.ts — server only
 *
 * Facts Jarvis learns about the user in conversation ("finds OOPS hard", "studies best at night").
 * Stored in the same Mem0 `memories` table as journal facts, but:
 *   - written verbatim (`infer: false`) — no second LLM rewriting what Jarvis already summarised,
 *   - tagged `metadata.source = 'jarvis'` and WITHOUT `entry_id`, so they never show up as
 *     "from their journal / their own words" (journal paths require entry_id), and the journal
 *     itself stays the user's own writing.
 * Every chat reply and call gets the full list (it's small), so nothing depends on a similarity search.
 */

import { supabase } from '@/lib/supabase';
import { mem0, MEM0_USER_ID } from '@/lib/ai/memory';

export const JARVIS_SOURCE = 'jarvis';
/** Newest first; enough for a personal profile without bloating every prompt. */
const MAX_FACTS = 40;

export interface JarvisFact { id: string; fact: string; createdAt: string }

export async function listJarvisFacts(limit = MAX_FACTS): Promise<JarvisFact[]> {
  const { data, error } = await supabase
    .from('memories')
    .select('id, metadata, created_at')
    .eq('metadata->>source', JARVIS_SOURCE)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? [])
    .map((r) => ({ id: String(r.id), fact: String((r.metadata as { data?: string } | null)?.data ?? ''), createdAt: r.created_at }))
    .filter((f) => f.fact);
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

/** Save one fact unless the same sentence is already stored. */
export async function rememberFact(fact: string): Promise<{ saved: boolean; duplicate?: boolean }> {
  const clean = fact.trim().replace(/\s+/g, ' ');
  if (!clean) return { saved: false };
  const existing = await listJarvisFacts(200);
  if (existing.some((f) => norm(f.fact) === norm(clean))) return { saved: false, duplicate: true };
  await mem0.add(clean, { userId: MEM0_USER_ID, infer: false, metadata: { source: JARVIS_SOURCE } });
  return { saved: true };
}

/** Delete the stored fact that best matches `hint` (word overlap). Returns the deleted text, if any. */
export async function forgetFact(hint: string): Promise<string | null> {
  const words = norm(hint).split(' ').filter((w) => w.length > 2);
  if (!words.length) return null;
  const facts = await listJarvisFacts(200);
  let best: JarvisFact | null = null;
  let bestScore = 0;
  for (const f of facts) {
    const text = norm(f.fact);
    const score = words.filter((w) => text.includes(w)).length;
    if (score > bestScore) { best = f; bestScore = score; }
  }
  if (!best) return null;
  await mem0.delete(best.id);
  return best.fact;
}

/** Prompt block shared by the chat reply and every call. Empty string when nothing is known yet. */
export function formatJarvisFacts(facts: JarvisFact[]): string {
  if (!facts.length) return '';
  const day = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
  return [
    "WHAT YOU'VE LEARNED ABOUT THEM (saved by you from earlier conversations, not their journal).",
    'Use it to tailor what you say — e.g. a subject they find hard gets a smaller first step or a different approach.',
    "Don't recite it unless they ask what you know about them.",
    ...facts.map((f) => `- [${day(f.createdAt)}] ${f.fact}`),
  ].join('\n');
}
