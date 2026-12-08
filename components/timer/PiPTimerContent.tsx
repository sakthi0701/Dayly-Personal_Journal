'use client';

import { useTimer } from '@/components/timer/TimerProvider';
import { Pause, Play, Plus, Coffee, ExternalLink, Zap, X, Timer, Watch } from 'lucide-react';
import { useState, useCallback, useEffect, useRef } from 'react';

function fmt(s: number) {
  const m = Math.floor(s / 60).toString().padStart(2, '0');
  const sec = (s % 60).toString().padStart(2, '0');
  return `${m}:${sec}`;
}

interface PiPTimerContentProps {
  /** Called when the user wants to close the PiP window from within it */
  onClose: () => void;
}

const DEFAULT_DISTRACTIONS = [
  { label: 'Social Media', emoji: '📱' },
  { label: 'Web Browsing', emoji: '🌐' },
  { label: 'Chat / Interruption', emoji: '💬' },
  { label: 'Mind Wandering', emoji: '💭' },
  { label: 'Snack / Break', emoji: '☕' },
];

// Layout borrowed from the `new-ui` redesign (user-requested: its pop-out timer was really good),
// kept in the old zinc/indigo colours and sentence case. Big countdown first; don't shrink it.
const SCREEN = 'flex flex-col h-screen bg-zinc-950 text-white select-none';
const FONT = { fontFamily: 'Inter, system-ui, -apple-system, sans-serif' };
const PRIMARY = 'w-full flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-bold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors';
const SECONDARY = 'w-full flex items-center justify-center gap-1.5 py-2 rounded-xl text-sm font-medium bg-zinc-800 hover:bg-zinc-700 text-zinc-300 hover:text-white border border-zinc-700/50 transition-colors';

/**
 * Compact timer UI rendered inside the Document PiP window via React Portal.
 * Because createPortal keeps it in the React tree, useTimer() context works normally.
 * Handles running/paused state, distraction logging with refocus prompt, AND post-session break prompt.
 */
export default function PiPTimerContent({ onClose }: PiPTimerContentProps) {
  const remaining = useTimer(state => state.remaining);
  const status = useTimer(state => state.status);
  const mode = useTimer(state => state.mode);
  const duration = useTimer(state => state.duration);
  const task = useTimer(state => state.task);
  const strictMode = useTimer(state => state.strictMode);
  const isBreak = useTimer(state => state.isBreak);
  const notToDoItems = useTimer(state => state.notToDoItems);
  const pauseTimer = useTimer(state => state.pauseTimer);
  const resumeTimer = useTimer(state => state.resumeTimer);
  const abandonTimer = useTimer(state => state.abandonTimer);
  const startTimer = useTimer(state => state.startTimer);
  const extendTimer = useTimer(state => state.extendTimer);
  const setDuration = useTimer(state => state.setDuration);
  const logDistraction = useTimer(state => state.logDistraction);

  const [showDistractionPicker, setShowDistractionPicker] = useState(false);

  // User-requested: the not-to-do library is picked from HERE (when "Distracted" is tapped), not
  // before the session on the focus page. Keep this fetch if the picker is restyled.
  const [library, setLibrary] = useState<{ label: string; emoji: string }[]>([]);
  useEffect(() => {
    fetch('/api/not-to-do')
      .then((r) => r.json())
      .then((d) => setLibrary((d.items ?? []).map((i: { label: string; emoji: string }) => ({ label: i.label, emoji: i.emoji }))))
      .catch(() => null); // offline: the defaults below still work
  }, []);
  const [refocusPrompt, setRefocusPrompt] = useState<string | null>(null);
  const refocusTimerRef = useRef<NodeJS.Timeout | null>(null);

  const state = { status, mode, duration, task, strictMode, isBreak };

  const isPaused = state.status === 'paused';
  const isCompleted = state.status === 'completed' && state.mode === 'pomodoro';

  const progress = state.mode === 'pomodoro' && state.duration > 0
    ? Math.max(0, Math.min(1, 1 - remaining / state.duration))
    : 0;

  useEffect(() => {
    return () => {
      if (refocusTimerRef.current) clearTimeout(refocusTimerRef.current);
    };
  }, []);

  const handleSelectDistraction = (item: { label: string; emoji: string }) => {
    logDistraction(item);
    setShowDistractionPicker(false);
    setRefocusPrompt('Take a breath and get back to it.');

    if (refocusTimerRef.current) clearTimeout(refocusTimerRef.current);
    refocusTimerRef.current = setTimeout(() => {
      setRefocusPrompt(null);
    }, 3000);
  };

  // ── Break handlers (same logic as GlobalTimerUI) ──────────────────────────
  const handleBreakExtend = useCallback(() => {
    extendTimer(1);
  }, [extendTimer]);

  // ── Refocus screen (3-second duration) ─────────────────────────────────────
  if (refocusPrompt) {
    return (
      <button
        type="button"
        className={`${SCREEN} w-full items-start justify-center px-5 text-left`}
        style={FONT}
        onClick={() => {
          if (refocusTimerRef.current) clearTimeout(refocusTimerRef.current);
          setRefocusPrompt(null);
        }}
        title="Click anywhere to return to timer"
      >
        <span className="text-2xl font-bold leading-tight text-amber-400">Distraction logged</span>
        <span className="mt-2 text-sm text-zinc-200">{refocusPrompt}</span>
        <span className="mt-3 text-xs text-zinc-500">Tap anywhere to go back to the timer</span>
      </button>
    );
  }

  // ── Quick-tap Distraction Picker Screen ───────────────────────────────────
  if (showDistractionPicker) {
    // The user's not-to-do library first (plus any set by a Telegram-started session), then defaults.
    // All of them are listed (it scrolls): the old grid cut the list off at six.
    const combinedPresets: { label: string; emoji: string }[] = [];
    for (const item of [...library, ...(notToDoItems ?? []), ...DEFAULT_DISTRACTIONS]) {
      if (!combinedPresets.some((p) => p.label.toLowerCase() === item.label.toLowerCase())) combinedPresets.push(item);
    }

    return (
      <div className={SCREEN} style={FONT}>
        <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-zinc-800">
          <span className="flex items-center gap-1.5 text-sm font-bold">
            <Zap className="w-4 h-4 text-amber-400" /> Distracted by
          </span>
          <button
            type="button"
            onClick={() => setShowDistractionPicker(false)}
            aria-label="Close"
            className="flex items-center justify-center w-7 h-7 rounded-lg text-zinc-500 hover:text-white hover:bg-zinc-800 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* One tap logs it and goes back to the timer */}
        <ul className="flex-1 min-h-0 overflow-y-auto divide-y divide-zinc-800/80">
          {combinedPresets.map((item) => (
            <li key={item.label}>
              <button
                type="button"
                onClick={() => handleSelectDistraction(item)}
                className="w-full flex items-center gap-2 px-3 py-2 text-left text-sm text-zinc-200 hover:bg-amber-500/15 hover:text-amber-200 transition-colors"
              >
                <span className="shrink-0 w-5 text-center">{item.emoji}</span>
                <span className="truncate">{item.label}</span>
              </button>
            </li>
          ))}
        </ul>

        <p className="px-3 py-1.5 border-t border-zinc-800 text-xs text-zinc-500">One tap logs it</p>
      </div>
    );
  }

  // ── Completed / Break Prompt ──────────────────────────────────────────────
  if (isCompleted) {
    return (
      <div className={`${SCREEN} justify-center px-5`} style={FONT}>
        {state.isBreak ? (
          <>
            <p className="text-2xl font-bold leading-tight text-emerald-400">Break over</p>
            <p className="mt-1 mb-4 text-sm text-zinc-400">Time to get back into deep work.</p>
            <div className="flex flex-col gap-2 w-full">
              <button
                type="button"
                onClick={() => {
                  setDuration(25);
                  startTimer(state.task, state.strictMode, []);
                }}
                className={PRIMARY}
              >
                <Play className="w-4 h-4 fill-current" /> Start focus (25 min)
              </button>
              <div className="flex gap-2">
                <button type="button" onClick={handleBreakExtend} className={SECONDARY}>
                  <Plus className="w-4 h-4" /> 1 min
                </button>
                <button type="button" onClick={() => { abandonTimer(); onClose(); }} className={SECONDARY}>
                  Dismiss
                </button>
              </div>
            </div>
          </>
        ) : (
          <>
            <p className="text-2xl font-bold leading-tight text-emerald-400">Session complete</p>
            <p className="mt-1 mb-4 text-sm text-zinc-400">Review it in the main tab to claim coins.</p>
            <div className="flex flex-col gap-2 w-full">
              <button
                type="button"
                onClick={() => {
                  if (window.opener) {
                    window.opener.focus();
                    window.opener.location.href = '/focus';
                  }
                }}
                className={PRIMARY}
              >
                <ExternalLink className="w-4 h-4" /> Open review
              </button>
              <button type="button" onClick={handleBreakExtend} className={SECONDARY}>
                <Plus className="w-4 h-4" /> Add 1 minute
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  // ── Running / Paused ─────────────────────────────────────────────────────
  const board = isPaused
    ? { word: 'Paused', tone: 'text-amber-400', bar: 'bg-amber-500' }
    : state.isBreak ? { word: 'On break', tone: 'text-emerald-400', bar: 'bg-emerald-500' }
    : { word: 'Running', tone: 'text-indigo-400', bar: 'bg-indigo-500' };
  const ModeIcon = state.mode === 'pomodoro' ? (state.isBreak ? Coffee : Timer) : Watch;

  return (
    <div className={SCREEN} style={FONT}>
      {/* Progress bar */}
      <div className="h-2 bg-zinc-800/80 shrink-0" aria-hidden>
        <div className={`h-full transition-all duration-700 ${board.bar}`} style={{ width: `${progress * 100}%` }} />
      </div>

      {/* Status, countdown, task */}
      <div className="flex-1 flex flex-col justify-center min-h-0 px-4">
        {/* keyed on the word so it flips in each time the status changes */}
        <span key={board.word} role="status" className={`pip-flap self-start flex items-center gap-1.5 text-sm font-semibold ${board.tone}`}>
          <ModeIcon className="w-4 h-4" /> {board.word}
        </span>
        <p className={`mt-1 text-[min(26vw,84px)] font-extrabold tabular-nums tracking-tight leading-none ${isPaused ? 'text-zinc-500' : 'text-white'}`}>
          {fmt(remaining)}
        </p>
        {state.task && (
          <p className="mt-1 text-sm font-semibold text-zinc-300 truncate" title={state.task.title}>
            {state.task.title}
          </p>
        )}
      </div>

      {/* Control bar */}
      <div className="flex items-stretch gap-2 px-4 pb-4 shrink-0">
        <button
          type="button"
          onClick={isPaused ? resumeTimer : pauseTimer}
          aria-label={isPaused ? 'Resume' : 'Pause'}
          className={`flex-1 flex items-center justify-center py-2.5 rounded-xl transition-colors ${isPaused
            ? 'bg-indigo-600 hover:bg-indigo-500 text-white'
            : 'border border-indigo-500/60 text-indigo-300 hover:bg-indigo-600 hover:text-white'}`}
        >
          {isPaused ? <Play className="w-5 h-5 fill-current" /> : <Pause className="w-5 h-5 fill-current" />}
        </button>

        {/* +1 min extend (Pomodoro only) */}
        {state.mode === 'pomodoro' && (
          <button
            type="button"
            onClick={() => extendTimer(1)}
            title="Extend by 1 minute"
            aria-label="Add 1 minute"
            className="px-3 rounded-xl text-sm font-semibold bg-zinc-800 hover:bg-zinc-700 text-zinc-300 hover:text-white border border-zinc-700/50 transition-colors"
          >
            +1
          </button>
        )}

        {/* Distracted button replacing abandon button */}
        <button
          type="button"
          onClick={() => setShowDistractionPicker(true)}
          title="I got distracted (Log & Refocus)"
          className="flex items-center gap-1.5 px-3 rounded-xl text-sm font-semibold bg-zinc-800 hover:bg-amber-500/15 text-zinc-300 hover:text-amber-300 border border-zinc-700/50 hover:border-amber-500/40 transition-colors"
        >
          <Zap className="w-4 h-4 text-amber-400" /> Distracted
        </button>
      </div>
    </div>
  );
}
