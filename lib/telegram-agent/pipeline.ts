/**
 * lib/telegram-agent/pipeline.ts
 *
 * Two-tier LLM pipeline for the Dayly Telegram AI Agent.
 *
 * Tier 1 — gpt-oss-20b (router):
 *   Fast, cheap model. Receives snapshot + history + user message.
 *   Outputs tool calls ONLY. No prose.
 *
 * Tier 2 — gpt-oss-120b (Jarvis responder):
 *   Smart model. Receives tool results + journal context.
 *   Outputs the final Telegram message in Jarvis voice.
 *   Also fires the Go Deeper engine if journal was logged.
 */

import Groq from 'groq-sdk';
import fs from 'fs';
import path from 'path';
import { supabase } from '@/lib/supabase';
import { generateGoDeeperQuestion } from '@/lib/ai/groq';
import { mem0, searchMemories } from '@/lib/ai/memory';
import { listJarvisFacts, formatJarvisFacts } from '@/lib/ai/jarvisMemory';
import { generateEmbedding } from '@/lib/embeddings';
import { stripHtml } from '@/lib/utils/text';
import { toRelativeDate } from '@/lib/utils/date';
import { DEFAULT_TIME_ZONE, dayWindow } from '@/lib/utils/day';
import { AGENT_TOOLS, type ToolName } from './tools';
import { executeTools, buildActiveSnapshot, type ToolCall, type ToolResult } from './executor';

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

// ── Types ──────────────────────────────────────────────────────────────────────

export interface ConversationMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface PipelineResult {
  response: string;
  toolResults: ToolResult[];
  journalEntryId?: string; // set if log_journal was called — used for background embedding
}

// ── Read User Context ──────────────────────────────────────────────────────────
function getUserContext(): string {
  try {
    const contextPath = path.join(process.cwd(), 'user_context.md');
    return fs.readFileSync(contextPath, 'utf-8');
  } catch (e) {
    return '';
  }
}

/** "Friday, 13 Nov 2026, 07:45 pm" in IST — the router's sense of "now". Shared by Telegram and the in-app chat. */
export function getISTDateTimeString(): string {
  return new Date().toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'long',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

/**
 * Short-term memory: how many recent messages (last 24h, all channels) the agent sees.
 * Raised from 6 so a brainstorm or "I'm on a break" back-and-forth in the in-app chat keeps
 * its thread; long-term facts come from Mem0, not from this window.
 */
const CHAT_WINDOW = 10;

// ── System prompts ─────────────────────────────────────────────────────────────

function buildRouterPrompt(
  snapshot: Awaited<ReturnType<typeof buildActiveSnapshot>>,
  istDateTime: string
): string {
  const habitsDone = snapshot.habitsCompleted.length > 0
    ? `Done: ${snapshot.habitsCompleted.join(', ')}`
    : 'None done yet';
  const habitsLeft = snapshot.habitsRemaining.length > 0
    ? `Remaining: ${snapshot.habitsRemaining.join(', ')}`
    : 'All habits complete!';

  return `You are a tool-calling router for the Dayly productivity app.
Your ONLY job: analyze the user message and call the correct tool(s). Output tool calls only — no prose.

CURRENT TIME (IST): ${istDateTime}

ACTIVE STATE:
Habits today → ${habitsDone} | ${habitsLeft}
Top tasks → ${snapshot.topTasks.length > 0 ? snapshot.topTasks.join(' | ') : 'No active tasks'}
Pressure tasks → ${snapshot.topPressure.length > 0 ? snapshot.topPressure.join(' | ') : 'None'}

USER CONTEXT:
${getUserContext()}

ROUTING RULES:
• "done X" / "finished X" / "completed X" (habit name) → log_habits(status: success)
• "skipping X" / "won't do X today" → log_habits(status: skipped)
• "failed X" / "couldn't do X" → log_habits(status: failed)
• "done with [task]" / "finished [project]" → complete_tasks or complete_pressure_tasks
• "add task" / "new task" / "remind me to" → add_tasks
• "urgent" / "deadline" / "pressure task" → add_pressure_tasks
• "log X" / "journal X" / "note that X" / "save this" (not a habit or task) → log_journal(content: X)
• "add this to yesterday's journal" / "log for yesterday: X" → log_journal(content: X, day: "yesterday")
• "today's journal log" / "show my journal" / "what did I write yesterday" → read_journal (NEVER log_journal — asking to see the journal is not an entry)
• If the last assistant message starts with 📓 (the end-of-day "how did today go" question), the user's reply
  IS their journal → log_journal(content: their reply, first person, their own words). This is the one
  exception to "journal only on request" — the 📓 message asked for it.
• Taking a break / gaming / going out WITH an end time or duration ("gaming till 9:30", "badminton for an hour")
  → pause_calls(until_ist, reason). Work out until_ist from CURRENT TIME. No end time given → NO tools
  (the reply asks until when; their answer, e.g. "till 10", then → pause_calls).
• "I'm back" / "back early" / "resume my calls" → resume_calls
• They reveal something LASTING about themselves (a subject they find hard, what helps/hurts their focus,
  a preference, a constraint, a goal) or say "remember that…" → remember_fact(fact), alongside any other tool.
  One short third-person sentence. Not for passing moods or tasks.
• "forget that…" / "that's not true anymore" about something about them → forget_fact(hint)
• Life updates, feelings, plans, "I'm taking a break / gaming / going out", brainstorming an idea → NO tools.
  Only journal when they ASK to save it. (Auto-journaling hijacked brainstorms and break chats with a
  "Saved + Go Deeper" reply; the user wants journaling on request only. Don't revert.)
• "stats" / "coins" / "how am I doing" → get_stats
• "start a focus timer" / "pomodoro" / "focus N min" → start_focus_timer(minutes, focus_on only if they said what)
  ONLY when they want it to start NOW. A plan for later ("I'll do the pomodoro after 9:30", "later I'll focus")
  → NO tools — no timer, and no set_reminder unless they ASK to be reminded.
  (A break chat's "I'll do X after" once started a real timer mid-game. Don't remove.)
• If the last assistant message asked what they are focusing on, the user's reply IS focus_on →
  call start_focus_timer(minutes from that earlier request, focus_on: reply). Do NOT log it as a journal entry.
• "start a break" / "N min break" → start_break_timer
• "stop the timer" / "cancel focus" / "end break" → stop_timer
• "remind me at X" / "set reminder" → set_reminder
• "my reminders" / "show reminders" → list_reminders
• "cancel/delete reminder X" → delete_reminder
• Multiple actions in one message → call multiple tools simultaneously
• Pure chat / question / ambiguous → call NO tools (leave for conversational response)`;
}

// ── Conversation intent ────────────────────────────────────────────────────────

/**
 * What the user is doing right now. Decided by a small classifier BEFORE the reply is written, so the
 * CODE controls whether open tasks are even in the reply prompt. Prompt-only rules ("nudge at most once",
 * "accept the break") were ignored by gpt-oss-120b in live tests: break replies kept ending in
 * "which habit next?". Removing the items from the prompt is what stops it. Don't go back to rules alone.
 */
/** Tools that are part of the conversation itself — they don't turn the reply into task talk. */
const CONVERSATION_TOOLS = ['pause_calls', 'resume_calls', 'remember_fact', 'forget_fact'];

export type ChatIntent = 'tasks' | 'break_start' | 'break_settled' | 'brainstorm' | 'chat';
const INTENTS: ChatIntent[] = ['tasks', 'break_start', 'break_settled', 'brainstorm', 'chat'];

async function classifyIntent(history: ConversationMessage[], userMessage: string): Promise<ChatIntent> {
  const recent = history.slice(-4)
    .map((m) => `${m.role === 'user' ? 'User' : 'Jarvis'}: ${m.content.replace(/\s+/g, ' ').slice(0, 200)}`)
    .join('\n');
  try {
    const res = await groq.chat.completions.create({
      model: 'openai/gpt-oss-20b',
      messages: [
        {
          role: 'system',
          content: `Classify what the user is doing in their LATEST message. Reply with JSON {"intent": "<one>"}.
tasks          – progress updates, asking about tasks/habits/stats, wanting to work NOW (not during a break)
break_start    – announcing a break or leisure (gaming, sport, going out, resting) and Jarvis has NOT yet replied to that break
break_settled  – still about the same break, after Jarvis already replied to it. INCLUDES telling Jarvis their plan
                 for work AFTER the break ("I'll do X after 9:30", "will finish it when I'm back"), saying bye, "sounds good".
                 If the recent chat shows a break in progress and they mention later work, it is break_settled, not tasks.
brainstorm     – thinking through an idea, asking for ideas or questions about a project/topic
chat           – venting, feelings, small talk, anything personal that is not the above`,
        },
        { role: 'user', content: `RECENT CHAT:
${recent || '(none)'}

LATEST MESSAGE:
${userMessage}` },
      ],
      response_format: { type: 'json_object' },
      reasoning_effort: 'low',
      temperature: 0,
      max_tokens: 300, // includes reasoning tokens
    });
    const intent = JSON.parse(res.choices[0]?.message?.content ?? '{}').intent;
    return INTENTS.includes(intent) ? intent : 'tasks';
  } catch (err) {
    console.error('[Pipeline] Intent classify failed:', err);
    return 'tasks'; // the old behaviour: full accountability context
  }
}

/** Per-intent guidance; the open-items block is only included where work talk belongs. */
// showHabits is separate: with habits listed, "going to play cricket" got "✅ Exercise logged" (nothing was
// logged) even with a no-false-claims rule. Break warnings are about deadlines, so breaks see tasks only.
const INTENT_GUIDE: Record<ChatIntent, { guide: string; showItems: boolean; showHabits?: boolean }> = {
  tasks: {
    showItems: true,
    showHabits: true,
    guide: 'They are talking about work. Be the accountability partner: specific, name the next item.',
  },
  break_start: {
    showItems: true,
    guide: `They are starting a break. Be glad for them. If something in THEIR OPEN ITEMS is overdue or due today,
mention it ONCE by name and ask what their plan is for it. You may warn; you never refuse a break.
If WHAT JUST HAPPENED shows calls were paused, say so in a few words ("I'll hold the calls till 9:30").
If they gave no end time, ask until when, so you can hold the calls.`,
  },
  break_settled: {
    showItems: false,
    guide: `They are on a break and have already heard about their work. Accept what they said with a short, warm
send-off ("Enjoy it — we'll pick up after"). 1–2 sentences. No tasks, no habits, no question about work.`,
  },
  brainstorm: {
    showItems: false,
    guide: `They are thinking through an idea. Be a thinking partner: ask sharp questions about THE IDEA
(who it's for, what's hard, what they'd try first), offer an angle they may not have considered. No tasks or habits.`,
  },
  chat: {
    showItems: false,
    guide: 'They want to talk, not plan. Be a friend: respond to what they actually said. No tasks or habits.',
  },
};

function buildResponderPrompt(
  snapshot: Awaited<ReturnType<typeof buildActiveSnapshot>>,
  toolResults: ToolResult[],
  intent: ChatIntent,
  aboutThem: string,
): string {
  const actionsTaken = toolResults.map((r) => `• [${r.tool_name}] ${r.summary}`).join('\n');
  const nextTask = snapshot.topTasks[0] ?? null;
  const nextPressure = snapshot.topPressure[0] ?? null;
  const { guide, showItems, showHabits } = INTENT_GUIDE[intent];

  const openItems = showItems
    ? `THEIR OPEN ITEMS (live database — chat history can be stale, never list a task or deadline that is not here):
${!showHabits ? '' : snapshot.habitsRemaining.length > 0 ? `Habits remaining today: ${snapshot.habitsRemaining.join(', ')}` : 'All habits done today! ✅'}
${nextTask ? `Next task: ${nextTask}` : 'No pending tasks'}
${nextPressure ? `Top pressure task: ${nextPressure}` : ''}`
    : '';

  // One persona for every situation (friend + accountability partner). The situation-specific part
  // comes from INTENT_GUIDE, chosen in code — see classifyIntent for why.
  return `You are Jarvis — the user's friend and accountability partner, chatting by text (Telegram or the Dayly app).
Think of a sharp friend who knows their schedule: warm, direct, honest, a little dry wit. Not a drill sergeant.

RIGHT NOW: ${guide}
Your earlier messages in the history include scheduled check-ins that list tasks — don't copy their style unless RIGHT NOW is about work.

WHAT JUST HAPPENED:
${actionsTaken || '(No tools called — pure conversation)'}

${openItems}

USER CONTEXT:
${getUserContext()}

${aboutThem}

YOUR RULES:
1. Be brief: usually under 80 words — it's read on a phone, never one dense paragraph.
   Go a little longer only when they're thinking something through with you.
2. No generic praise. If something good happened, name it specifically.
3. When you talk about work: pending Pressure Tasks come first; otherwise normal tasks or habits.
4. If a habit was logged → brief specific reaction + ask about the next pending item BY NAME. Note whether a habit is [GOOD] or [BAD].
5. If a task/pressure task was completed → acknowledge specifically + name what's next.
6. If journal was logged → your response will have a Jarvis question appended automatically. Just output a short 1-sentence acknowledgment.
7. Layout: when you mention 2+ items (tasks, habits), put each on its own "- " bullet line,
   grouped under a short *bold* label line (e.g. *Pressure — due today*). Blank line before the closing question.
   A single-item reply stays as 1–2 plain sentences. Use *bold* for item names, _italic_ sparingly. No # headers, no tables.
8. Never use "Great job!", "Awesome!", or generic filler words.
9. End with a question that fits RIGHT NOW — or, for a break send-off, nothing at all.
10. If a timer was started → confirm in one line: what, how long, when it ends, and that it's running in the app. No follow-up push.
    If it was not started because one is already running → say so and offer "stop the timer".
11. Never say you logged, completed, saved or started anything unless it is listed in WHAT JUST HAPPENED.
    If remember_fact ran, acknowledge it in a few words ("Noted — I'll keep that in mind."), then carry on.
    (Live test: "going to play badminton" got "Exercise logged" with nothing logged. Don't remove.)

BEFORE YOU ANSWER, re-read this: ${guide}`;
}

// ── Journal pipeline (with Go Deeper) ─────────────────────────────────────────

export type JournalDay = 'today' | 'yesterday';

/**
 * Append a timestamped line to the journal entry of the user's day (04:00-based, IST — see
 * lib/utils/day.ts), creating the entry if needed. `day: 'yesterday'` files it under the
 * previous day (user-requested: Jarvis could not save to yesterday before).
 * Shared by the Telegram agent and Jarvis voice calls — keep it free of Telegram-only work.
 */
export async function appendToTodayJournal(content: string, day: JournalDay = 'today'): Promise<{ entryId: string; fullContent: string }> {
  const forYesterday = day === 'yesterday';
  const { start, end } = dayWindow(DEFAULT_TIME_ZONE, forYesterday ? -1 : 0);

  // Today's lines carry the time they were logged; a line added afterwards says so instead of
  // carrying a clock time from the wrong day.
  const timeIST = forYesterday ? 'Added the next day' : new Date().toLocaleTimeString('en-IN', {
    hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata',
  });

  // Append to today's first entry, whether it was written in the app (Tiptap HTML) or
  // from Telegram (plain text). Previously HTML entries were skipped, so Telegram logs
  // landed in a second entry for the same day. Don't reintroduce the plain-text filter.
  const { data: todayEntries } = await supabase
    .from('entries')
    .select('id, content')
    .gte('created_at', start)
    .lt('created_at', end)
    .order('created_at', { ascending: true })
    .limit(1);

  const existing = todayEntries?.[0] ?? null;

  let entryId: string;
  let fullContent: string;

  if (existing) {
    const isHtml = (existing.content ?? '').trimStart().startsWith('<');
    fullContent = isHtml
      ? `${existing.content}<p>${escapeHtml(`${timeIST} · ${content}`)}</p>`
      : `${existing.content ?? ''}\n\n${timeIST} · ${content}`;
    const { error } = await supabase.from('entries').update({ content: fullContent }).eq('id', existing.id);
    if (error) throw new Error(error.message);
    entryId = existing.id;
  } else {
    fullContent = `${timeIST} · ${content}`;
    const { data: newEntry, error } = await supabase
      .from('entries')
      // A new entry for yesterday is dated 11 pm of that day so every day-based screen files it there.
      .insert({ content: fullContent, created_at: forYesterday ? new Date(Date.parse(end) - 5 * 3_600_000).toISOString() : new Date().toISOString() })
      .select('id')
      .single();
    if (error) throw new Error(error.message);
    entryId = newEntry.id;
  }

  return { entryId, fullContent };
}

async function processJournal(content: string, day: JournalDay = 'today'): Promise<{ entryId: string; goDeeperQuestion: string }> {
  const { entryId, fullContent } = await appendToTodayJournal(content, day);

  // Fetch Mem0 context for Go Deeper question
  let datedContext: { content: string; date: string }[] = [];
  try {
    const searchResults = await searchMemories(content, 15);
    if (searchResults?.results?.length > 0) {
      datedContext = searchResults.results.map((res: { memory: string; createdAt?: string }) => ({
        content: res.memory,
        date: toRelativeDate(res.createdAt ?? new Date().toISOString()),
      }));
    }
  } catch (e) {
    console.error('[Pipeline] Mem0 search failed:', e);
    // Fallback to recent entries
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { data: recent } = await supabase
      .from('entries').select('content, created_at').gte('created_at', thirtyDaysAgo)
      .order('created_at', { ascending: false }).limit(15);
    datedContext = (recent ?? [])
      .map((e) => ({
        content: e.content?.trimStart().startsWith('<') ? stripHtml(e.content) : (e.content ?? ''),
        date: toRelativeDate(e.created_at),
      }))
      .filter((e) => e.content.trim().length > 10);
  }

  const goDeeperQuestion = await generateGoDeeperQuestion(stripHtml(fullContent), datedContext);
  return { entryId, goDeeperQuestion };
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ── Background journal work (called via after()) ───────────────────────────────

export async function processJournalBackground(entryId: string, content: string): Promise<void> {
  try {
    // Embed the whole (merged) entry, not just the new line — the embedding represents the entry
    const { data: entry } = await supabase.from('entries').select('content').eq('id', entryId).single();
    const embedding = await generateEmbedding(stripHtml(entry?.content ?? content));
    await supabase.from('entries').update({ embedding }).eq('id', entryId);
  } catch (e) { console.error('[Pipeline] Embedding failed:', e); }
  try {
    await mem0.add(content, { userId: 'default_user', metadata: { entry_id: entryId } });
  } catch (e) { console.error('[Pipeline] Mem0 add failed:', e); }
}

// ── Conversation history ───────────────────────────────────────────────────────

export async function loadHistory(limit = 6): Promise<ConversationMessage[]> {
  // Only the last 24h: older turns made the LLM restate long-gone tasks as "due today"
  // (e.g. pressure tasks added 5 Oct, deleted since, re-listed on 1 Nov). Don't remove.
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data } = await supabase
    .from('telegram_messages')
    .select('role, content')
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(limit);
  return ((data ?? []) as ConversationMessage[]).reverse();
}

export async function saveHistory(role: 'user' | 'assistant', content: string): Promise<void> {
  await supabase.from('telegram_messages').insert({ role, content });
  // Prune old messages: keep last 50
  const { data: old } = await supabase
    .from('telegram_messages')
    .select('id')
    .order('created_at', { ascending: false })
    .range(50, 1000);
  if (old?.length) {
    await supabase.from('telegram_messages').delete().in('id', old.map((r) => r.id));
  }
}

// ── Main pipeline ──────────────────────────────────────────────────────────────

export async function runAgentPipeline(
  userMessage: string,
  istDateTime: string
): Promise<PipelineResult> {
  // Load context in parallel
  const [snapshot, history, facts] = await Promise.all([
    buildActiveSnapshot(),
    loadHistory(CHAT_WINDOW),
    // What Jarvis has learned about them — context, not a dependency
    listJarvisFacts().catch((e) => { console.error('[Pipeline] Jarvis facts unavailable:', e); return []; }),
  ]);

  // Intent runs alongside the router (no added wait); used only by the Tier 2 prompt
  const intentPromise = classifyIntent(history, userMessage);

  // ── Tier 1: Route (gpt-oss-20b) ─────────────────────────────────────────────
  let toolCalls: ToolCall[] = [];
  try {
    const routerMessages: Groq.Chat.ChatCompletionMessageParam[] = [
      { role: 'system', content: buildRouterPrompt(snapshot, istDateTime) },
      ...history.map((m) => ({ role: m.role, content: m.content }) as Groq.Chat.ChatCompletionMessageParam),
      { role: 'user', content: userMessage },
    ];

    const routerCompletion = await groq.chat.completions.create({
      model: 'openai/gpt-oss-20b',
      messages: routerMessages,
      tools: AGENT_TOOLS,
      tool_choice: 'auto',
      temperature: 0.1,
      max_tokens: 500,
    });

    toolCalls = (routerCompletion.choices[0]?.message?.tool_calls ?? []) as ToolCall[];
  } catch (err) {
    console.error('[Pipeline] Tier 1 router failed:', err);
    // Continue with no tool calls — Tier 2 will respond conversationally
  }

  // ── Execute tools ────────────────────────────────────────────────────────────
  let toolResults: ToolResult[] = [];
  let journalEntryId: string | undefined;
  let goDeeperQuestion: string | undefined;

  if (toolCalls.length > 0) {
    // Handle journal separately (needs Go Deeper question)
    const journalCall = toolCalls.find((tc) => tc.function.name === 'log_journal');
    const nonJournalCalls = toolCalls.filter((tc) => tc.function.name !== 'log_journal');

    // Run non-journal tools
    if (nonJournalCalls.length > 0) {
      toolResults = await executeTools(nonJournalCalls);
    }

    // Process journal with Go Deeper engine
    if (journalCall) {
      try {
        const args = JSON.parse(journalCall.function.arguments);
        const { entryId, goDeeperQuestion: question } = await processJournal(args.content, args.day === 'yesterday' ? 'yesterday' : 'today');
        journalEntryId = entryId;
        goDeeperQuestion = question;
        toolResults.push({
          tool_call_id: journalCall.id,
          tool_name: 'log_journal',
          success: true,
          data: { entry_id: entryId },
          summary: `Journal saved${args.day === 'yesterday' ? " to YESTERDAY's entry" : ''}: "${String(args.content).slice(0, 80)}..."`,
        });
      } catch (err) {
        console.error('[Pipeline] Journal processing failed:', err);
        toolResults.push({
          tool_call_id: journalCall.id,
          tool_name: 'log_journal',
          success: false,
          data: {},
          summary: 'Journal save failed.',
        });
      }
    }
  }

  // ── Tier 2: Respond (gpt-oss-120b) ──────────────────────────────────────────

  // A tool ran (habit logged, task done, timer…) → that's work talk, whatever the classifier said.
  // Pausing/resuming calls is part of the break conversation, so it keeps the classifier's intent.
  const workTool = toolCalls.some((tc) => !CONVERSATION_TOOLS.includes(tc.function.name));
  const intent: ChatIntent = workTool ? 'tasks' : await intentPromise;
  console.log(`[Pipeline] intent=${intent} tools=${toolCalls.length}`);

  // Build the message chain for Tier 2 including tool results
  const responderMessages: Groq.Chat.ChatCompletionMessageParam[] = [
    { role: 'system', content: buildResponderPrompt(snapshot, toolResults, intent, formatJarvisFacts(facts)) },
    ...history.map((m) => ({ role: m.role, content: m.content }) as Groq.Chat.ChatCompletionMessageParam),
    { role: 'user', content: userMessage },
  ];

  // If tools were called, include them in the message chain for context
  if (toolCalls.length > 0) {
    responderMessages.push({
      role: 'assistant',
      content: `I processed these actions: ${toolResults.map((r) => r.summary).join(' | ')}`,
    } as Groq.Chat.ChatCompletionMessageParam);
  }

  let response: string;
  try {
    const responderCompletion = await groq.chat.completions.create({
      model: 'openai/gpt-oss-120b',
      messages: responderMessages,
      temperature: 0.65,
      // gpt-oss spends hidden reasoning tokens from this same budget. At 400, topic-judgement turns
      // used 398 on reasoning and returned an EMPTY reply. Reply length is set by the prompt (≈80 words),
      // not by this cap. Don't lower it back.
      max_tokens: 1500,
    });
    // `||` not `??`: a cut-off reply comes back as "" — never send an empty message
    response = responderCompletion.choices[0]?.message?.content?.trim() || 'Done.';
    if (responderCompletion.choices[0]?.finish_reason === 'length') {
      console.warn('[Pipeline] Reply cut off by max_tokens', responderCompletion.usage);
    }
  } catch (err) {
    console.error('[Pipeline] Tier 2 responder failed:', err);
    // Fallback: use tool summaries directly
    response = toolResults.length > 0
      ? toolResults.map((r) => r.summary).join('\n')
      : 'Got it. What else?';
  }

  // Append Go Deeper question if journal was logged
  if (goDeeperQuestion) {
    response = `✅ _Saved._\n\n🧠 *Jarvis:* ${goDeeperQuestion}`;
  }

  // Focus timer requested without a target: ask with a fixed question (the router's next turn
  // keys off "what are you focusing on" in history to complete the call — keep the wording).
  const focusQuestion = toolResults.find((r) => r.tool_name === 'start_focus_timer' && r.data.needs_focus_on);
  if (focusQuestion) {
    response = `🎯 ${focusQuestion.data.minutes}-min focus. What are you focusing on?`;
  }

  // Journal read-back is sent verbatim — the responder's 80-word limit would summarise it away
  const journalRead = toolResults.find((r) => r.tool_name === 'read_journal' && r.success);
  if (journalRead) {
    response = journalRead.data.found
      ? `📓 *${journalRead.data.label}'s journal*\n\n${journalRead.data.text}`
      : `📓 Nothing in your journal for ${journalRead.data.label} yet.`;
  }

  return { response, toolResults, journalEntryId };
}
