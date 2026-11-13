'use client';

/**
 * Global Jarvis call scheduler. Mounted once in the root layout.
 *
 * - Polls every 20s; when the next call is due (and inside active hours, and no focus
 *   session is running) it rings.
 * - Decline / finished → next call after the interval; snooze → after the chosen minutes;
 *   unanswered → retry in 15 min.
 * - On Android the next 24h of calls are pre-armed as native alarms (lib/voice/notify.ts), so
 *   they ring with the app closed; tapping one answers. Opening the app late skips stale calls.
 * - On the web, a hidden tab gets a system notification when it rings (a closed tab can't ring).
 * - At 11 pm (JOURNAL_CALL_HOUR) a separate end-of-day JOURNAL call rings once per day, only if today's
 *   journal hasn't been started in the app. Decline/miss/finish = done for the day; snooze = later tonight.
 *   If it's missed, the 11:30 pm server cron sends a "tell me about your day" chat message instead.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import CallScreen, { type CallPhase } from './CallScreen';
import { JOURNAL_CALL_HOUR, type CallKind } from '@/lib/voice/constants';
import { useTimerStore } from '@/lib/store/useTimerStore';
import { isNative } from '@/lib/mobile';
import {
  CALL_NOW_EVENT, CALL_SETTINGS_EVENT, alignToWindow, getNextCallAt, loadCallSettings, scheduleCallIn, setNextCallAt,
  upcomingCallSlots,
} from '@/lib/voice/settings';
import {
  CALL_NOTIFICATION_KIND, clearDeliveredCallNotifications, showRingNotification, syncCallNotifications,
} from '@/lib/voice/notify';

const POLL_MS = 20_000;
const MISSED_RETRY_MIN = 15;
const FOCUS_RETRY_MIN = 10;
/**
 * A call overdue by more than this was missed while the app was closed. Opening the app then
 * skips to the next slot instead of ringing instantly (user found "rings the moment I open it"
 * jarring). Tapping the call notification still answers immediately.
 */
const STALE_MS = 10 * 60_000;

// ── End-of-day journal call bookkeeping (per device, like the rest of the call schedule) ──
const JOURNAL_KEY = 'dayly_journal_call';
interface JournalCallState { day: string; snoozeUntil?: number }

function localDay(): string {
  return new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, device time
}
function readJournalState(): JournalCallState | null {
  try { return JSON.parse(localStorage.getItem(JOURNAL_KEY) ?? 'null'); } catch { return null; }
}
function writeJournalState(s: JournalCallState) {
  localStorage.setItem(JOURNAL_KEY, JSON.stringify(s));
}
/** Due = past 11 pm local, not yet handled today, not snoozed into the future. */
function journalCallDue(): boolean {
  if (new Date().getHours() < JOURNAL_CALL_HOUR) return false;
  const st = readJournalState();
  if (!st || st.day !== localDay()) return true;
  return st.snoozeUntil !== undefined && Date.now() >= st.snoozeUntil;
}

/**
 * Server-side break pause (lib/callPause.ts) — set from chat, Telegram or a call. Returns the pause end
 * (ms) or null. A failed lookup counts as "not paused": ringing beats silently skipping a check-in.
 */
async function fetchPausedUntil(): Promise<number | null> {
  try {
    const res = await fetch(`/api/calls/pause?t=${Date.now()}`);
    const data = await res.json();
    const until = data.pausedUntil ? new Date(data.pausedUntil).getTime() : NaN;
    return res.ok && until > Date.now() ? until : null;
  } catch {
    return null;
  }
}
/** While paused, look again every few minutes so "I'm back early" (resume_calls) takes effect soon. */
const PAUSE_RECHECK_MS = 5 * 60_000;

function isFocusRunning(): boolean {
  const { status, isBreak } = useTimerStore.getState();
  return status === 'running' && !isBreak;
}

/** Reschedule only while calls are enabled (a manual "Call me now" mustn't arm the schedule). */
function rescheduleIn(minutes: number) {
  const s = loadCallSettings();
  if (s.enabled) scheduleCallIn(minutes, s);
}

export default function SenseiCallManager() {
  const [phase, setPhase] = useState<CallPhase | null>(null);
  const [kind, setKind] = useState<CallKind>('checkin');
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const journalChecking = useRef(false);
  const pauseChecking = useRef(false);

  /** Ring the journal call if it's due and today's journal isn't written in the app yet. */
  const checkJournal = useCallback(async (): Promise<boolean> => {
    if (phaseRef.current || journalChecking.current || !journalCallDue()) return false;
    const s = loadCallSettings();
    if (!s.enabled) return false;
    if (s.skipDuringFocus && isFocusRunning()) return false; // try again on the next poll
    journalChecking.current = true;
    try {
      if (await fetchPausedUntil()) return false; // on a break — rings once the pause ends (still after 11 pm)
      const res = await fetch('/api/voice/journal-status');
      const data = await res.json();
      if (!res.ok) return false;
      if (data.writtenInApp) { writeJournalState({ day: localDay() }); return false; }
      if (phaseRef.current) return false;
      setKind('journal');
      setPhase('ringing');
      return true;
    } catch {
      return false; // offline — next poll retries
    } finally {
      journalChecking.current = false;
    }
  }, []);

  const check = useCallback(() => {
    if (phaseRef.current) return;
    const s = loadCallSettings();
    if (!s.enabled) return;

    const next = getNextCallAt();
    if (next === null) {
      scheduleCallIn(s.intervalMin, s);
      return;
    }
    const now = Date.now();
    if (now < next) return;

    if (now - next > STALE_MS) {
      setNextCallAt(upcomingCallSlots(next, s, 48 * 3_600_000, 1)[0] ?? alignToWindow(now + s.intervalMin * 60_000, s));
      return;
    }

    const aligned = alignToWindow(now, s);
    if (aligned > now) {
      setNextCallAt(aligned); // quiet hours — wait for the window to open
      return;
    }
    if (s.skipDuringFocus && isFocusRunning()) {
      scheduleCallIn(FOCUS_RETRY_MIN, s); // never interrupt deep work
      return;
    }
    if (pauseChecking.current) return;
    pauseChecking.current = true;
    void fetchPausedUntil().then((until) => {
      pauseChecking.current = false;
      if (phaseRef.current) return;
      if (until) {
        // On a break: wait, but re-check every few minutes in case they come back early.
        // When the pause ends this rings as the "welcome back" call (the token route sees the ended pause).
        setNextCallAt(Math.min(until, Date.now() + PAUSE_RECHECK_MS));
        return;
      }
      setKind('checkin');
      setPhase('ringing');
    });
  }, []);

  // Poll + react to settings changes / "Call me now"
  useEffect(() => {
    // The journal call goes first; regular check-ins only if it didn't ring
    const tick = () => { void checkJournal().then((rang) => { if (!rang) check(); }); };
    const init = setTimeout(tick, 3000); // let the app hydrate first
    const id = setInterval(tick, POLL_MS);
    const callNow = () => { if (!phaseRef.current) { setKind('checkin'); setPhase('call'); } };
    window.addEventListener(CALL_SETTINGS_EVENT, check);
    window.addEventListener(CALL_NOW_EVENT, callNow);
    return () => {
      clearTimeout(init);
      clearInterval(id);
      window.removeEventListener(CALL_SETTINGS_EVENT, check);
      window.removeEventListener(CALL_NOW_EVENT, callNow);
    };
  }, [check, checkJournal]);

  // Android: keep the next 24h of calls armed as native alarms (they fire with the app closed)
  useEffect(() => {
    if (!isNative()) return;
    void syncCallNotifications();
    const resync = () => void syncCallNotifications();
    window.addEventListener(CALL_SETTINGS_EVENT, resync);

    const removers: (() => void)[] = [];
    let cancelled = false;
    (async () => {
      const { App } = await import('@capacitor/app');
      const { LocalNotifications } = await import('@capacitor/local-notifications');
      const handles = await Promise.all([
        App.addListener('appStateChange', ({ isActive }) => {
          if (isActive) { check(); resync(); }
        }),
        // Tapping a call notification = answering it, even if the slot is "stale"
        LocalNotifications.addListener('localNotificationActionPerformed', ({ notification }) => {
          if (notification.extra?.kind === CALL_NOTIFICATION_KIND && !phaseRef.current) { setKind('checkin'); setPhase('call'); }
        }),
      ]);
      if (cancelled) handles.forEach((h) => h.remove());
      else removers.push(...handles.map((h) => () => h.remove()));
    })();

    return () => {
      cancelled = true;
      window.removeEventListener(CALL_SETTINGS_EVENT, resync);
      removers.forEach((r) => r());
    };
  }, [check]);

  // While ringing: drop the tray copy on Android; raise a system notification on a hidden web tab
  useEffect(() => {
    if (phase !== 'ringing') return;
    void clearDeliveredCallNotifications();
    return showRingNotification();
  }, [phase]);

  const close = useCallback((nextInMin: number) => {
    setPhase(null);
    rescheduleIn(nextInMin);
  }, []);

  /** Journal call over: once a day — only a snooze brings it back tonight. Leaves the check-in schedule alone. */
  const closeJournal = useCallback((snoozeMin?: number) => {
    setPhase(null);
    writeJournalState(snoozeMin ? { day: localDay(), snoozeUntil: Date.now() + snoozeMin * 60_000 } : { day: localDay() });
  }, []);

  if (!phase) return null;
  const interval = loadCallSettings().intervalMin;

  if (kind === 'journal') {
    return (
      <CallScreen
        phase={phase}
        kind="journal"
        onAccept={() => setPhase('call')}
        onDecline={() => closeJournal()}
        onSnooze={(m) => closeJournal(m)}
        onMissed={() => closeJournal()}
        onFinished={() => closeJournal()}
      />
    );
  }

  return (
    <CallScreen
      phase={phase}
      onAccept={() => setPhase('call')}
      onDecline={() => close(interval)}
      onSnooze={(m) => close(m)}
      onMissed={() => close(MISSED_RETRY_MIN)}
      onFinished={() => close(interval)}
    />
  );
}
