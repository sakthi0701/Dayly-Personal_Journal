# BUILD_NOTES

## System Map
_Rebuilt from the code on 2026-11-13._

### What this app does
Dayly is a single-user "active memory journal" and productivity app. You write or speak journal entries; an AI turns them into searchable memories, asks follow-up questions ("Go Deeper"), and later coaches you ("Jarvis") using your journal plus your real execution data (tasks, habits, focus timer sessions, goals). A gamification layer (XP, coins, streaks, shields, a "Sun Warrior" avatar) rewards consistency. It runs as a Next.js web app on Vercel, wrapped in an Android app (Capacitor) with home-screen widgets, and is also reachable through a Telegram bot and a live voice-call feature.

### Main pieces
All app code lives in `E:\Dayly\dayly`.

- **Pages (`app/`)**: `page.tsx` (home dashboard), `today/` (Day Plan calendar), `entries/` (list, new, edit), `tasks/`, `action/` (tasks, goals/habits, pressure plan tabs), `focus/` (timer), `analytics/`, `dashboard/`, `insights/` (focus charts, KPIs, avatar; `/Jarvis`, `/analytics`, `/dashboard` redirect here), `chat/` (text Jarvis, sidebar label "Jarvis"; shared conversation), `settings/`.
- **API routes (`app/api/`)**: server endpoints for entries, tasks (+subtasks, tags, reorder), pressure-tasks, plan (calendar boxes and the day view), goals, habits, timer (start/complete/abandon/break/remote), coins/shop, stats, not-to-do, session-review, chat (in-app Jarvis, runs the Telegram agent), calls/pause (is a break pause active?), go-deeper, advice, transcribe, voice (token/tool/save), telegram, whatsapp, atlas-sync, and two cron endpoints (`cron/tick`, `cron/reminders`).
- **UI components (`components/`)**: grouped by feature: `timer/` (Pomodoro/stopwatch, floating mini player, Picture-in-Picture), `tasks/`, `entries/` (Tiptap editor with a fill-in template picker; templates live in `lib/journal/templates.ts`; the old `MoodSelector.tsx` is unused), `gamification/`, `plan/` (the day calendar), `voice/` (call screen), `layout/` (sidebar, hourly check-in dialog, widget sync, notifications), `auth/` (PIN lock), `settings/`, `analytics/`.
- **`lib/ai/`**: `jarvisMemory.ts` (facts Jarvis learns about the user: remember/forget/list, tagged `source: jarvis`), `groq.ts` (LLM calls: advice, Go Deeper, Telegram replies, audio transcription), `memory.ts` (Mem0 memory store config + `searchMemories`), `memorySources.ts` (maps remembered facts back to dated journal entries).
- **`lib/telegram-agent/`**: the Telegram/voice "agent": `pipeline.ts` (two-step LLM: small router model picks tools, big model writes the reply), `tools.ts` (tool definitions), `executor.ts` (runs tools against Supabase), `checkin.ts` (builds scheduled check-in messages).
- **`lib/voice/`**: Gemini Live voice-call support (`liveCall.ts` is the browser audio engine; `prompt.ts` holds two call prompts: check-in and end-of-day journal; `journal.ts` checks today's journal; `constants.ts`, `settings.ts`, `notify.ts`).
- **Other `lib/`**: `callPause.ts` (break pause for calls/check-ins, stored as a `🎮 Back from break` telegram_reminders row), `gamification.ts` (coins, streak, avatar state), `utils/day.ts` (the one place that decides what day it is for you: your day starts at 04:00), `statsEvents.ts` (tells the sidebar to re-read coins and streak), `habitPenalty.ts` (weekly coin penalties for missed habits), `plan/` (works out the day: boxes, real focus sessions, Google Calendar events, unaccounted time), `stats/` (execution summaries), `search/journal.ts` (hybrid keyword + memory + semantic search), `embeddings.ts` (Gemini embeddings), `atlas-sync.ts` (mirrors tasks from a separate "Atlas" study app), `remoteTimer.ts` (lets the Telegram bot start the app's timer), `cache.ts` (offline cache, offline entry queue, widget sync), `mobile.ts` (Capacitor helpers), `store/useTimerStore.ts` (timer state), `supabase.ts` (DB client).
- **Android (`android/`)**: Capacitor shell plus Kotlin widgets (Tasks, Goals, Habits, Sun Warrior), a boot receiver, and `WidgetBroadcasterPlugin` for pushing updates from the web app to widgets.
- **`supabase/`**: SQL scripts you run by hand in the Supabase dashboard (coins, remote timer, cron jobs, Atlas sync, Mem0 user id fix, day plan). **`telegram-lambda/`**: old AWS Lambda reminder jobs, superseded by `cron/tick`; only `register_webhook.py` is still current.
- **`docs/project-context.md`** (in `E:\Dayly\docs`): hand-written project briefing; partly out of date (see drift notes in chat).

### How data flows
Typical action: you write a journal entry on `/entries/new`.
1. The Tiptap editor saves it via the entries API into the Supabase `entries` table.
2. `POST /api/process-entry` strips HTML, creates a Gemini embedding (768 numbers) saved on the entry, and sends the text to Mem0, which uses Gemini to extract a few durable "facts" (commitments, outcomes, patterns) into the Supabase `memories` table.
3. The page then calls `POST /api/stats/sync`, where `lib/gamification.ts` counts today toward your streak and pays the entry's coins in `user_stats`; the sidebar refreshes its balance straight away.
4. `POST /api/go-deeper` pulls the last two days of entries plus semantically similar memories and asks Groq (`gpt-oss-120b`) for a reflection question, which appears inline in the editor.
5. Later, texting Jarvis on `/chat` (`/api/chat`) runs the same agent as Telegram (tools included). Telegram texts, scheduled check-ins, voice-call recaps and in-app messages all live in `telegram_messages`: ONE conversation every channel reads (agent sees the last 10 from 24h). Each message is also labelled by a small intent classifier (tasks / break_start / break_settled / brainstorm / chat); the label decides whether open tasks and habits are put in the reply prompt at all.

Telegram path: Telegram posts to `/api/telegram` → only your chat ID is accepted → voice notes are transcribed (Groq Whisper) → the router model picks tools → `executor.ts` reads/writes Supabase → the 120b model writes the reply → reply sent; history and embeddings are saved afterwards in `after()`. Supabase `pg_cron` calls `/api/cron/tick` every 30 min (morning/check-in/evening messages, deadline alerts, Monday habit penalties, 07:00 Atlas sync, 23:30 "📓 tell me about your day" if the journal call didn't happen) and `/api/cron/reminders` for due reminders.

Timer path: the timer lives in the browser (Zustand + `localStorage`); `timer/start|complete|abandon` APIs write `time_blocks`, and completion opens a session review that awards XP/coins. The Telegram bot can start a timer through the single-row `remote_timer` table, which open app tabs poll and adopt.

### Where data lives
- **Supabase (Postgres + pgvector)** is the source of truth. Tables used by the code: `entries`, `entry_images`, `tasks`, `task_tags`, `tags`, `pressure_tasks`, `goals`, `habits`, `habit_logs`, `time_blocks`, `plan_blocks`, `focus_breaks`, `session_reviews`, `not_to_do_items`, `user_stats`, `coin_transactions`, `shop_items`, `sensei_threads`/`sensei_messages` (no longer used by code, data left in place), `memories`, `history`, `telegram_messages`, `telegram_reminders`, `telegram_processed_updates`, `remote_timer`. RPCs: `match_documents`, `apply_coin_tx`, `buy_shield`, `increment_goal_total`, `increment_goal_completed`.
- **Browser `localStorage`**: running timer (`dayly_timer_v1`), timezone choice, PIN hash, last check-in time, SWR cache. Survives refresh, not a cleared browser.
- **Android `CapacitorStorage` SharedPreferences**: widget data; refreshed by the web app or the widget's refresh button.
- **Local files**: `user_context.md` (personal context fed to the Telegram agent; read from disk at runtime), plus ignored scratch files (`test_audio.raw`, `api_error.json`).
- **External APIs**: Google Calendar (read-only, private iCal links), Groq (LLM + Whisper), Google Gemini (embeddings, Mem0 extraction, Live voice calls), Telegram Bot API, Atlas (`ATLAS_URL`, separate app), Vercel (hosting, `dayly7.vercel.app`).
- **Env vars read by code**: `GOOGLE_CALENDAR_ICS_URL` and/or numbered `GOOGLE_CALENDAR_ICS_URL1`, `…2` … (optional; one secret iCal address per calendar; needed both in `.env.local` and Vercel), `GROQ_API_KEY`, `GEMINI_API_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `CRON_SECRET`, `WHATSAPP_BOT_SECRET`, `ATLAS_URL`, `ATLAS_EXPORT_SECRET`, `NEXT_PUBLIC_MASTER_PIN`.

### Glossary
- **Next.js 16 (App Router)**: React framework; pages in `app/`, server endpoints as `route.ts` files.
- **Supabase / pgvector**: hosted Postgres with vector search, used for all data and memory similarity.
- **Mem0 (`mem0ai`)**: library that extracts short "facts" from text and stores/searches them as vectors. Patched via `patch-package` for the 768-dim embedding size.
- **Embedding**: a list of numbers representing text meaning, used to find similar entries/memories.
- **Groq**: fast LLM host; runs `gpt-oss-120b` (smart), `gpt-oss-20b` (router), `llama-3.3-70b` and Whisper (speech-to-text).
- **Gemini / Gemini Live**: Google models for embeddings, memory extraction and the real-time voice call.
- **Jarvis**: the in-app AI coach/persona (older code comments call it Zoro/Sensei).
- **Chat intent**: per-message label from `classifyIntent` in `lib/telegram-agent/pipeline.ts`; picks the reply guidance in code instead of relying on prompt rules.
- **Go Deeper**: AI feature that asks a reflection question after an entry.
- **Pressure Plan / Pressure tasks**: deadline-driven tasks separate from normal tasks.
- **Not-to-do**: your library of distractions. It is no longer picked before a session; it appears in the pop-out timer when you tap "Distracted".
- **The user's day**: 04:00 to 04:00 in your time zone, not midnight to midnight. Work at 1 am counts for the day that is ending.
- **Streak**: consecutive days that each have 60+ minutes of focus or any journal entry.
- **Day Plan**: the Today calendar. A **box** is a planned slot for a task (`plan_blocks`); a **sitting** is focus time that really happened (`time_blocks` merged when gaps are 15 min or less); **unaccounted** is waking time (07:00–02:00) with no focus, break or Google Calendar event.
- **iCal / `ical.js`**: the standard calendar feed format, and the library that reads it (including repeating events).
- **Estimates**: tasks are sized in minutes (`estimated_minutes`, `elapsed_minutes`). The old pomodoro columns remain in the database, unused.
- **XP vs Coins**: XP is lifetime and drives level; coins are spendable, can be penalized, and buy shop items and streak shields.
- **Zustand**: tiny state library; holds the timer.
- **Tiptap**: rich-text editor for journal entries.
- **Capacitor**: wraps the web app as an Android app; the app loads the live Vercel URL.
- **pg_cron / pg_net**: Supabase extensions that call the cron API routes on a schedule.
- **`after()`**: Next.js hook that runs work after the response is sent (used for background embedding).
- **Document PiP**: browser Picture-in-Picture window that keeps the timer visible.
- **Atlas**: separate study-planner app whose daily tasks are mirrored into Dayly.
- **BMAD (`_bmad/`, `.agent/`)**: an AI-workflow framework at the repo root; not part of the app.

## Change Log
- **2026-11-13 — Stage 5: Android calls.** Root cause 1 (code): `lib/voice/notify.ts` returned the Capacitor plugin Proxy from an async function, so `await` hung on its fake `.then` and no call alarm was ever scheduled; now returns `{ LN }`. Root cause 2 (Vivo): frozen apps lose their alarms; fixed by the user setting battery optimisation to "Don't optimise" + allowing exact alarms. Verified on-device with test notifications.
- **2026-11-13 — Stage 4: Jarvis remembers.** `remember_fact` / `forget_fact` tools (chat, Telegram, calls). Facts saved verbatim to Mem0 `memories` (`infer: false`, `metadata.source = 'jarvis'`, no `entry_id`, so journal-only paths skip them). The full list feeds the chat reply prompt and `buildAccountabilityContext` (calls + check-ins). These tools don't turn a reply into task talk.
- **2026-11-13 — Stage 3: pause calls from chat.** New `pause_calls` / `resume_calls` agent tools (chat, Telegram and voice calls). A pause is one `telegram_reminders` row (`lib/callPause.ts`), so no migration: while active the laptop holds calls (re-checks `/api/calls/pause` every 5 min), cron skips check-ins + evening review (deadline alerts stay), and when it ends the reminders cron sends "ready to get back to work?" and the next call opens as a welcome-back call. Fixed `istToUtc` parsing in the server's timezone (5.5 h off when run locally). `docs/project-context.md` brought up to date.
- **2026-11-13 — End-of-day journal call.** At 23:00 local the laptop's call manager rings a separate "journal" call (once a day, only if today's journal wasn't started in the app editor, needs scheduled calls on). The token route picks `buildJournalCallInstruction` for `kind: 'journal'`: reflection, plan-vs-actual check against yesterday's "Plan for tomorrow:" line, tomorrow's plan, read-back then auto-save via log_journal. Recap saved as "[Voice journal call…". If no such recap by 23:30 IST, cron sends a 📓 message (Telegram + chat); the router journals the reply. Not built: Android alarm for the journal call.
- **2026-11-13 — Intent routing + Insights page.** Added `classifyIntent` (gpt-oss-20b, JSON, runs in parallel with the tool router). On break/brainstorm/chat the reply prompt gets no task list (break_start gets tasks but not habits). Added "never claim an action not in WHAT JUST HAPPENED". Renamed the old Jarvis page to `/insights`; sidebar now shows Jarvis → `/chat` and Insights. Lesson from live tests: test replies left in `telegram_messages` get copied by the model, so clean test turns out of history.
- **2026-11-13 — Shared Jarvis chat + one persona (Stage 1–2 of the check-in redesign).** Added `/chat` page and `/api/chat` on the Telegram agent pipeline, sharing `telegram_messages` with Telegram and call recaps. Removed the Jarvis Insight panel and `/api/Jarvis/*` routes. Rewrote the text responder and call prompts as one friend/accountability persona: follow the user's topic, nudge at most once, warn-but-allow breaks. Router: journal only on request; timers only when asked to start now. Responder `max_tokens` 400→1500 (reasoning tokens were eating the reply). Pressure deadlines now show time. Known gap: break replies still sometimes add a habit question. Next stages: server-side call schedule + pause/resume, Jarvis-written memory facts, Android ringing on Vivo.

### Logic fixes from the redesign, kept on the old UI - 2026-12-08
- **What & Why:** The owner tried a full redesign (saved on the local `new-ui` branch, not deployed) and preferred the old look, so only its bug fixes were copied into `master`: the day starts at 04:00, the streak counts focus as well as journaling, coins update immediately, entries are no longer paid twice, tasks finished through Jarvis pay coins, Jarvis can journal to yesterday, "due today" no longer shows Overdue, expanding subtasks no longer crashes the Action page, and the not-to-do picker moved into the pop-out timer.
- **Input → Process → Output:** Anything asking "what is today?" calls `todayStr` / `dayOf` / `dayWindow` in `lib/utils/day.ts`, which subtract 4 hours before reading the date. Finishing a focus session calls `creditStreakForFocus`, which counts today once its completed focus reaches 60 min. Actions that earn coins call `notifyStatsChanged()`, and the sidebar re-reads `/api/stats/user` on that event, on page change and when the tab comes back into view.
- **State & Storage:** No new tables or columns. The last streak day is worked out from `user_stats.streak_start_date` + `streak_days`. A journal entry created for yesterday is dated 23:00 of that day.
- **Key Decisions & Trade-offs:**
  - Copied logic only, file by file; the redesign's theme, lettering and layouts were not brought over. Estimates stay in pomodoros for now: the switch to minutes belongs with the Day Plan (Today page), which is ported separately.
  - With the pre-session picker gone, strict mode no longer requires choosing not-to-dos, and the "clean session" bonus can only come from Telegram-started sessions.

### Journal templates replace the mood picker - 2026-12-08
- **What & Why:** The mood emoji row above the journal editor is replaced by a "Template:" row with Daily review, Thought record (CBT), Slip analysis and Weekly review. Ported from the `new-ui` redesign but restyled in the old zinc/indigo look; picking a mood wasn't useful, a guided structure gives more honest entries.
- **Input → Process → Output:** Tapping a template inserts each section as a small heading with an empty line under it, below the paragraph the cursor is in (or at the end if the editor hasn't been clicked), and puts the cursor on the first answer line. Hints are Tiptap Placeholder decorations on those empty lines, so they are shown but never saved.
- **State & Storage:** No database changes. New entries save no mood; edits don't send mood and `PATCH /api/entries/[id]` only updates it when sent, so old moods stay. `stripHtml` now keeps line breaks, so Jarvis and the voice call read "Plan for tomorrow:" as its own line.
- **Key Decisions & Trade-offs:**
  - Template wording copied unchanged from `new-ui`; the picker and heading styles were rewritten in the old palette (indigo sentence-case headings, not the redesign's capital sign lettering).
  - Added the missing placeholder CSS, so the "What's on your mind today?" prompt shows for the first time. `MoodSelector.tsx` left in place, unused.

### Journal grouped by month, shortened entries - 2026-12-08
- **What & Why:** The journal timeline now sits under month headings ("November 2026 · 8 entries") and each entry shows a 2-line text preview instead of the full entry, so the page is scannable. Ported from the `new-ui` redesign onto the old timeline look.
- **Input → Process → Output:** `EntriesList` receives entries newest first → consecutive entries of the same month are grouped → each entry's HTML is turned into plain text and clamped to two lines (`line-clamp-2`) → clicking an entry opens `/entries/[id]/edit`. Search results stay one flat list in relevance order.
- **State & Storage:** Nothing new stored; purely how the list is drawn.
- **Key Decisions & Trade-offs:**
  - Images are no longer drawn in the list; an image count appears next to the time instead. The year moved from each entry into the month heading.
  - Months use the calendar date, not the 04:00 day, so a 1 am entry on the 1st sits under the new month.

### Habits as a table with weekly boxes - 2026-12-08
- **What & Why:** The habit cards on Action → Goals & Habits became two tables (good, bad): one row per habit with this week's seven day boxes, "x/goal this week", and today's status as a word or labelled Done / Failed / Skip buttons. Ported from the `new-ui` redesign in the old zinc/indigo styling; the old icon-only buttons were hard to read.
- **Input → Process → Output:** `/api/habits` → each habit's `habit_logs` are matched to this week's Mon–Sun days (04:00-based "today") → boxes filled (habit colour = done, rose = failed, outline = skipped, ring = today). Buttons post to `/api/habits/[id]/log` as before.
- **State & Storage:** No changes; same API and tables.
- **Key Decisions & Trade-offs:** Kept the old weekly summary card, add form and inline edit form (the edit form opens as an extra table row). On phones the week boxes and buttons move under the habit name instead of adding columns.

### Today page: day plan, minute estimates, calendar create and resize - 2026-12-08
- **What & Why:** A Today page shows one 04:00-to-04:00 calendar with planned task boxes, the focus time that really happened drawn over them, and unaccounted gaps. Ported from the `new-ui` redesign in the old styling, plus Google-Calendar-style creating and resizing so tasks can be made right on the calendar.
- **Input → Process → Output:** `/api/plan/day` combines boxes, focus sessions, breaks and unplanned tasks. Dragging a tray task or box places it. Dragging over empty time shows a live box that can be named, moved and stretched before **Create task** saves a task due that day plus its box. Dragging a saved box's bottom edge changes its length, and the task follows: estimate = minutes already worked + box length, due date = the box's day if it had none or a later one.
- **State & Storage:** `plan_blocks` and `focus_breaks` tables and the `tasks.estimated_minutes` / `elapsed_minutes` columns (`supabase/day_plan.sql`, already run). The unsaved new box lives only in the page, so a refresh discards it.
- **Key Decisions & Trade-offs:**
  - Left out the redesign's Google Calendar sync and phone nudges.
  - Estimates switched from pomodoros to minutes everywhere (timer, task form, Jarvis tools, Atlas sync), because a calendar box needs a length in minutes. Atlas sync leaves alone any task that already has a box.

### Dark scrollbars, one slider in the coins dialog - 2026-12-08
- **What & Why:** Scrollbars were bright white on the dark app, and the coins dialog had a scroll area inside another.
- **Input → Process → Output:** `globals.css` declares the app dark (`color-scheme: dark`) with thin grey scrollbars; the coins activity list now scrolls with the dialog.
- **State & Storage:** Nothing stored.
- **Key Decisions & Trade-offs:** Fixed globally instead of styling each scroll area; native date and time pickers turn dark too.

### Google Calendar events on Today - 2026-12-08
- **What & Why:** College, meals, gym and meetings from Google Calendar now show on Today, so they no longer count as unaccounted time. Brought over from the `new-ui` redesign in the old styling.
- **Input → Process → Output:** `/api/plan/day` fetches each private iCal link → `lib/plan/googleCalendar.ts` expands repeating events and keeps the timed ones for the 04:00 day → they are drawn as grey blocks, subtracted from unaccounted time, and a task box that overlaps one gets a warning.
- **State & Storage:** Nothing in the database. Each calendar is cached in server memory for 10 minutes (the Refresh button skips it) and lost on restart.
- **Key Decisions & Trade-offs:**
  - One-way (read-only): writing to Google would need a sign-in flow, so events are edited in Google Calendar.
  - All-day events are skipped because they don't block time.

### Pop-out timer layout from the redesign - 2026-12-08
- **What & Why:** The pop-out (Picture-in-Picture) timer got the redesign's layout, which was easier to read at a glance: a large countdown, a status line, the task name, and a distraction list showing every item.
- **Input → Process → Output:** Same timer actions as before; only `PiPTimerContent.tsx` changed how they are drawn, plus a small flip animation in `globals.css`.
- **State & Storage:** No changes.
- **Key Decisions & Trade-offs:** Kept the old zinc/indigo colours and sentence case. The distraction picker scrolls instead of cutting off after six.
