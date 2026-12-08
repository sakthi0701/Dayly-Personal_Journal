-- ============================================================
-- Dayly — Day Plan (calendar boxes, minute estimates, saved breaks)
-- Run in Supabase Dashboard → SQL Editor. Safe to re-run.
-- Design: concepts_brief.md (2026-11-18).
--
-- 1. tasks.estimated_minutes / tasks.elapsed_minutes replace the pomodoro counts.
--    The old estimated_pomodoros / elapsed_pomodoros columns are left in place
--    (not dropped) so this can be rolled back; the code no longer reads them.
-- 2. plan_blocks: one row per box on the day calendar (the PLAN). What really
--    happened stays in time_blocks; the two are matched when the day is read
--    (lib/plan/day.ts), never stored, so a wrong match is fixed by fixing code.
-- 3. focus_breaks: every break, so breaks don't count as "unaccounted time".
-- ============================================================

-- 1. Minutes instead of pomodoros ------------------------------------------------
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS estimated_minutes integer;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS elapsed_minutes   integer NOT NULL DEFAULT 0;

-- Old estimate × 25 min. Only fills rows not converted yet, so re-running is harmless.
UPDATE tasks SET estimated_minutes = GREATEST(COALESCE(estimated_pomodoros, 1), 1) * 25
WHERE estimated_minutes IS NULL;

-- Minutes already worked = sum of finished focus sessions for the task.
UPDATE tasks t SET elapsed_minutes = s.minutes
FROM (
  SELECT task_id, ROUND(SUM(duration) / 60.0)::integer AS minutes
  FROM time_blocks
  WHERE completed AND task_id IS NOT NULL
  GROUP BY task_id
) s
WHERE s.task_id = t.id AND t.elapsed_minutes = 0;

ALTER TABLE tasks ALTER COLUMN estimated_minutes SET DEFAULT 25;

-- 2. Plan boxes --------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS plan_blocks (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id         uuid        NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  planned_start   timestamptz NOT NULL,
  planned_minutes integer     NOT NULL CHECK (planned_minutes > 0),
  -- telegram_reminders row that nudges at planned_start (see app/api/cron/reminders)
  reminder_id     text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS plan_blocks_start_idx ON plan_blocks (planned_start);
CREATE INDEX IF NOT EXISTS plan_blocks_task_idx  ON plan_blocks (task_id);

-- 3. Breaks --------------------------------------------------------------------------
-- One row per break, written when it starts. ends_at is the planned end and is moved
-- to "now" if the break is ended early, so a break whose app was closed still counts.
CREATE TABLE IF NOT EXISTS focus_breaks (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  reminder_id text        UNIQUE,      -- the "break over" telegram_reminders row
  started_at  timestamptz NOT NULL DEFAULT now(),
  ends_at     timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS focus_breaks_start_idx ON focus_breaks (started_at);
