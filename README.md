# Dayly - Active Memory Journal

A single-user journal + productivity app: journal entries become searchable AI memories, and an AI coach (Jarvis) advises you using your journal and your real task/habit/focus data. See `BUILD_NOTES.md` for the full system map and `../docs/project-context.md` for detailed context.

## Setup

1.  **Install dependencies** (runs `patch-package` automatically):
    ```bash
    npm install --legacy-peer-deps
    ```

2.  **Environment variables** in `dayly/.env.local`:
    - `GROQ_API_KEY`, `GEMINI_API_KEY`
    - `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`
    - `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` (Telegram bot)
    - `CRON_SECRET` (protects `/api/cron/*`)
    - `ATLAS_URL`, `ATLAS_EXPORT_SECRET` (optional Atlas task sync)
    - `WHATSAPP_BOT_SECRET` (optional WhatsApp bridge)
    - `NEXT_PUBLIC_MASTER_PIN` (optional PIN fallback)

3.  **Database**: the base tables (entries, tasks, habits, etc.) were created in the Supabase dashboard and are **not** in this repo. The scripts in `supabase/` add specific features and are run by hand in the Supabase SQL Editor: `coins.sql`, `remote_timer.sql`, `cron_tick.sql`, `cron_reminders.sql`, `atlas_sync.sql`, `mem0_v3_user_id.sql`.

## Running the App

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Deployment

Hosted on Vercel (`dayly7.vercel.app`); the Android app (`android/`, Capacitor) loads that URL. Telegram webhook is registered with `telegram-lambda/register_webhook.py`; scheduled messages run from Supabase `pg_cron` calling `/api/cron/tick` and `/api/cron/reminders`.
