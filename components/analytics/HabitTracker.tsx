'use client';

import { useState, useEffect } from 'react';
import { DAY_START_HOUR } from '@/lib/utils/day';
import {
  Plus, Flame, Trash2, X, Loader2, TrendingUp, ShieldCheck,
  AlertOctagon, Pencil, Check, CalendarDays, SkipForward,
} from 'lucide-react';

interface HabitLog {
  id: string;
  logged_at: string;
  status: 'success' | 'failed' | 'skipped' | null;
}

interface Habit {
  id: string;
  name: string;
  icon?: string;
  color: string | null;
  habit_type: 'good' | 'bad' | null;
  frequency: { type: string; weekly_goal?: number } | null;
  created_at: string;
  habit_logs: HabitLog[];
}

// ─── Colour palette ───────────────────────────────────────────────────────────
const COLOR_MAP: Record<string, { dot: string; bar: string; success: string; fill: string }> = {
  indigo:  { dot: 'bg-indigo-500',  bar: 'bg-indigo-500',  success: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30',  fill: '#6366f1' },
  violet:  { dot: 'bg-violet-500',  bar: 'bg-violet-500',  success: 'bg-violet-500/20 text-violet-300 border-violet-500/30',  fill: '#8b5cf6' },
  emerald: { dot: 'bg-emerald-500', bar: 'bg-emerald-500', success: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30', fill: '#10b981' },
  amber:   { dot: 'bg-amber-500',   bar: 'bg-amber-500',   success: 'bg-amber-500/20 text-amber-300 border-amber-500/30',   fill: '#f59e0b' },
  rose:    { dot: 'bg-rose-500',    bar: 'bg-rose-500',    success: 'bg-rose-500/20 text-rose-300 border-rose-500/30',    fill: '#f43f5e' },
  sky:     { dot: 'bg-sky-500',     bar: 'bg-sky-500',     success: 'bg-sky-500/20 text-sky-300 border-sky-500/30',     fill: '#0ea5e9' },
};
const COLORS = Object.keys(COLOR_MAP);
const safeColor = (c: string | null) => COLOR_MAP[c ?? ''] ?? COLOR_MAP.indigo;

// ─── Date utilities ───────────────────────────────────────────────────────────
// The user's day starts at 04:00 (lib/utils/day.ts): before 4 am, "today" in this tracker is still
// the day that is ending, matching where /api/habits/[id]/log files the check-in. Don't use new Date().
function userNow(): Date {
  return new Date(Date.now() - DAY_START_HOUR * 3_600_000);
}

function getLocalDateStr(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** Returns the Monday of the ISO week containing `date` */
function getWeekStart(date: Date): Date {
  const d = new Date(date);
  const day = d.getDay(); // 0=Sun, 1=Mon…
  const diff = (day === 0 ? -6 : 1 - day); // shift so Monday = start
  d.setDate(d.getDate() + diff);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Count successful logs in a given Mon–Sun week (identified by its Monday date) */
function countWeekCompletions(habit: Habit, weekMonday: Date): number {
  const weekEnd = new Date(weekMonday);
  weekEnd.setDate(weekEnd.getDate() + 6);
  weekEnd.setHours(23, 59, 59, 999);

  return habit.habit_logs.filter((l) => {
    const d = new Date(l.logged_at);
    return d >= weekMonday && d <= weekEnd && l.status === 'success';
  }).length;
}

/** Current week Mon–Sun dates (7 elements) */
function getCurrentWeekDays(): Date[] {
  const monday = getWeekStart(userNow());
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(monday);
    d.setDate(d.getDate() + i);
    return d;
  });
}

/** Compute weekly streak: consecutive past weeks (not counting current) where completions >= goal */
function calcWeeklyStreak(habit: Habit, weeklyGoal: number): number {
  const createdDate = new Date(habit.created_at);
  createdDate.setHours(0, 0, 0, 0);
  let streak = 0;

  for (let weeksBack = 1; weeksBack <= 52; weeksBack++) {
    const refDate = userNow();
    refDate.setDate(refDate.getDate() - weeksBack * 7);
    const monday = getWeekStart(refDate);

    if (monday < createdDate) break; // don't count before habit existed

    const completions = countWeekCompletions(habit, monday);
    if (habit.habit_type === 'bad') {
      // Bad habit: streak = weeks with ZERO failures
      const failures = habit.habit_logs.filter((l) => {
        const d = new Date(l.logged_at);
        const weekEnd = new Date(monday);
        weekEnd.setDate(weekEnd.getDate() + 6);
        weekEnd.setHours(23, 59, 59, 999);
        return d >= monday && d <= weekEnd && l.status === 'failed';
      }).length;
      if (failures === 0) streak++;
      else break;
    } else {
      if (completions >= weeklyGoal) streak++;
      else break;
    }
  }
  return streak;
}

// ─── Weekly Summary ───────────────────────────────────────────────────────────
function WeeklySummaryCard({ habits }: { habits: Habit[] }) {
  const weekDays = getCurrentWeekDays();
  const monday = weekDays[0];
  const sunday = weekDays[6];

  const fmtShort = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const todayStr = getLocalDateStr(userNow());

  const goodHabits = habits.filter((h) => (h.habit_type ?? 'good') === 'good');
  const totalThisWeek = goodHabits.reduce((acc, h) => acc + countWeekCompletions(h, monday), 0);
  const totalGoal = goodHabits.reduce((acc, h) => acc + (h.frequency?.weekly_goal ?? 3), 0);
  const weekPct = totalGoal > 0 ? Math.min(100, Math.round((totalThisWeek / totalGoal) * 100)) : 0;

  const DAY_LABELS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

  return (
    <div className="bg-gradient-to-br from-zinc-900/80 to-zinc-950/80 border border-zinc-800/60 rounded-2xl p-5 mb-1">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <CalendarDays className="w-4 h-4 text-indigo-400" />
          <span className="text-sm font-semibold text-white">This Week</span>
          <span className="text-xs text-zinc-500">{fmtShort(monday)} – {fmtShort(sunday)}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-bold text-white">{totalThisWeek}</span>
          <span className="text-xs text-zinc-500">/ {totalGoal} completions</span>
        </div>
      </div>

      {/* Week-level progress bar */}
      <div className="h-2 bg-zinc-800 rounded-full overflow-hidden mb-4">
        <div
          className="h-full rounded-full bg-gradient-to-r from-indigo-500 to-violet-500 transition-all duration-700"
          style={{ width: `${weekPct}%` }}
        />
      </div>

      {/* Per-habit progress this week */}
      {goodHabits.length > 0 && (
        <div className="space-y-2.5">
          {goodHabits.map((h) => {
            const goal = h.frequency?.weekly_goal ?? 3;
            const done = countWeekCompletions(h, monday);
            const pct = Math.min(100, Math.round((done / goal) * 100));
            const colors = safeColor(h.color);

            return (
              <div key={h.id}>
                <div className="flex items-center justify-between mb-1">
                  <span className="text-xs text-zinc-400 truncate max-w-[160px]">{h.name}</span>
                  <div className="flex items-center gap-2">
                    {/* 7-day mini dots */}
                    <div className="flex gap-0.5">
                      {weekDays.map((day, i) => {
                        const ds = getLocalDateStr(day);
                        const isToday = ds === todayStr;
                        const isFuture = day > userNow();
                        const log = h.habit_logs.find((l) => getLocalDateStr(new Date(l.logged_at)) === ds);
                        let dotClass = 'bg-zinc-800';
                        if (!isFuture) {
                          if (log?.status === 'success') dotClass = colors.dot;
                          else if (log?.status === 'failed') dotClass = 'bg-rose-600';
                          else if (log?.status === 'skipped') dotClass = 'bg-zinc-600';
                        }
                        return (
                          <div
                            key={i}
                            title={`${DAY_LABELS[i]} ${ds}`}
                            className={`w-2.5 h-2.5 rounded-full ${dotClass} ${isToday ? 'ring-1 ring-white/30' : ''} transition-colors`}
                          />
                        );
                      })}
                    </div>
                    <span className={`text-[10px] font-semibold ${done >= goal ? 'text-emerald-400' : 'text-zinc-500'}`}>
                      {done}/{goal}
                    </span>
                  </div>
                </div>
                <div className="h-1 bg-zinc-800/80 rounded-full overflow-hidden">
                  <div className={`h-full rounded-full ${colors.bar} transition-all duration-500`} style={{ width: `${pct}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────
export default function HabitTracker() {
  const [habits, setHabits] = useState<Habit[]>([]);
  const [loading, setLoading] = useState(true);
  const [showAdd, setShowAdd] = useState(false);
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState('indigo');
  const [newType, setNewType] = useState<'good' | 'bad'>('good');
  const [newWeeklyGoal, setNewWeeklyGoal] = useState(3);
  const [logging, setLogging] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editColor, setEditColor] = useState('indigo');
  const [editWeeklyGoal, setEditWeeklyGoal] = useState(3);
  const [editSaving, setEditSaving] = useState(false);

  const fetchHabits = async () => {
    try {
      const res = await fetch('/api/habits');
      const data = await res.json();
      setHabits(data.habits ?? []);
    } catch (err) {
      console.error('[HabitTracker] fetch error', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { fetchHabits(); }, []);

  const handleLog = async (habitId: string, status: 'success' | 'failed') => {
    setLogging(habitId + status);
    try {
      const res = await fetch(`/api/habits/${habitId}/log`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (res.ok) fetchHabits();
    } catch (err) {
      console.error(err);
    } finally {
      setLogging(null);
    }
  };

  const handleSkip = async (habitId: string) => {
    setLogging(habitId + 'skipped');
    try {
      const res = await fetch(`/api/habits/${habitId}/log`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'skipped' }),
      });
      if (res.ok) fetchHabits();
    } catch (err) {
      console.error(err);
    } finally {
      setLogging(null);
    }
  };

  const handleDelete = async (habitId: string) => {
    try {
      await fetch(`/api/habits/${habitId}`, { method: 'DELETE' });
      setHabits((prev) => prev.filter((h) => h.id !== habitId));
    } catch (err) {
      console.error(err);
    }
  };

  const startEdit = (habit: Habit) => {
    setEditingId(habit.id);
    setEditName(habit.name);
    setEditColor(habit.color ?? 'indigo');
    setEditWeeklyGoal(habit.frequency?.weekly_goal ?? 3);
  };

  const handleEdit = async (habitId: string) => {
    if (!editName.trim()) return;
    setEditSaving(true);
    try {
      const res = await fetch(`/api/habits/${habitId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: editName.trim(), color: editColor, weekly_goal: editWeeklyGoal }),
      });
      if (res.ok) {
        setHabits((prev) =>
          prev.map((h) => h.id === habitId
            ? { ...h, name: editName.trim(), color: editColor, frequency: { ...(h.frequency ?? { type: 'weekly' }), weekly_goal: editWeeklyGoal } }
            : h
          )
        );
        setEditingId(null);
      }
    } catch (err) {
      console.error(err);
    } finally {
      setEditSaving(false);
    }
  };

  const handleAddHabit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setSaving(true);
    try {
      const res = await fetch('/api/habits', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newName.trim(),
          icon: newType === 'bad' ? '⚠️' : '✨',
          color: newType === 'bad' ? 'rose' : newColor,
          frequency: { type: 'weekly', weekly_goal: newType === 'bad' ? 1 : newWeeklyGoal },
          habit_type: newType,
        }),
      });
      if (res.ok) {
        setNewName('');
        setNewColor('indigo');
        setNewType('good');
        setNewWeeklyGoal(3);
        setShowAdd(false);
        fetchHabits();
      }
    } catch (err) {
      console.error(err);
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-24">
        <Loader2 className="w-5 h-5 text-indigo-400 animate-spin" />
      </div>
    );
  }

  const goodHabits = habits.filter((h) => (h.habit_type ?? 'good') === 'good');
  const badHabits  = habits.filter((h) => h.habit_type === 'bad');

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Flame className="w-5 h-5 text-orange-500" />
          <h2 className="text-base font-bold text-white">Habits</h2>
          {habits.length > 0 && (
            <span className="text-xs text-zinc-500 bg-zinc-800 px-2 py-0.5 rounded-full border border-zinc-700">
              {habits.length}
            </span>
          )}
        </div>
        <button
          onClick={() => setShowAdd(!showAdd)}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 rounded-lg text-xs text-zinc-300 font-medium transition-colors"
        >
          {showAdd ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
          {showAdd ? 'Cancel' : 'Add Habit'}
        </button>
      </div>

      {/* Weekly Summary Card — shown when there are good habits */}
      {goodHabits.length > 0 && <WeeklySummaryCard habits={habits} />}

      {/* Add Habit Form */}
      {showAdd && (
        <form onSubmit={handleAddHabit} className="p-4 bg-zinc-950/70 border border-zinc-800 rounded-xl space-y-4">
          {/* Type toggle */}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setNewType('good')}
              className={`flex-1 flex items-center justify-center gap-2 py-2 rounded-lg text-sm font-medium border transition-all ${
                newType === 'good'
                  ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                  : 'bg-zinc-900 border-zinc-700 text-zinc-500 hover:text-zinc-300'
              }`}
            >
              <ShieldCheck className="w-4 h-4" /> Good Habit
            </button>
            <button
              type="button"
              onClick={() => setNewType('bad')}
              className={`flex-1 flex items-center justify-center gap-2 py-2 rounded-lg text-sm font-medium border transition-all ${
                newType === 'bad'
                  ? 'bg-rose-500/20 border-rose-500/40 text-rose-300'
                  : 'bg-zinc-900 border-zinc-700 text-zinc-500 hover:text-zinc-300'
              }`}
            >
              <AlertOctagon className="w-4 h-4" /> Bad Habit
            </button>
          </div>

          <div className="space-y-1">
            <input
              autoFocus
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={
                newType === 'good'
                  ? 'Identity-based habit (e.g. Read 20 mins)'
                  : 'Habit to break (e.g. Checked phone first thing)'
              }
              className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-4 py-2.5 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:border-indigo-500 transition-colors"
            />
            {newType === 'bad' && (
              <p className="text-xs text-zinc-600 px-1">
                You&apos;ll mark <span className="text-rose-400">Gave in</span> on days you slip — silence means you held strong.
              </p>
            )}
          </div>

          {/* Weekly goal & colour — only for good habits */}
          {newType === 'good' && (
            <div className="flex items-center gap-4">
              {/* Weekly goal stepper */}
              <div className="flex items-center gap-2">
                <span className="text-xs text-zinc-500">Goal:</span>
                <div className="flex items-center gap-1.5 bg-zinc-900 border border-zinc-700 rounded-lg px-2 py-1">
                  <button
                    type="button"
                    onClick={() => setNewWeeklyGoal((v) => Math.max(1, v - 1))}
                    className="w-5 h-5 flex items-center justify-center text-zinc-400 hover:text-white transition-colors"
                  >−</button>
                  <span className="text-sm font-bold text-white w-4 text-center">{newWeeklyGoal}</span>
                  <button
                    type="button"
                    onClick={() => setNewWeeklyGoal((v) => Math.min(7, v + 1))}
                    className="w-5 h-5 flex items-center justify-center text-zinc-400 hover:text-white transition-colors"
                  >+</button>
                </div>
                <span className="text-xs text-zinc-600">× / week</span>
              </div>

              {/* Color picker */}
              <div className="flex items-center gap-2 flex-1 justify-end">
                <span className="text-xs text-zinc-500">Color:</span>
                <div className="flex gap-1.5">
                  {COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setNewColor(c)}
                      className={`w-5 h-5 rounded-full ${COLOR_MAP[c].dot} transition-all ${
                        newColor === c ? 'ring-2 ring-white/30 ring-offset-1 ring-offset-zinc-950 scale-125' : 'opacity-60 hover:opacity-100'
                      }`}
                    />
                  ))}
                </div>
              </div>
            </div>
          )}

          <button
            type="submit"
            disabled={saving || !newName.trim()}
            className="w-full py-2.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white rounded-lg text-sm font-medium transition-colors flex items-center justify-center gap-2"
          >
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
            {saving ? 'Adding…' : 'Add Habit'}
          </button>
        </form>
      )}

      {/* Empty state */}
      {habits.length === 0 && !showAdd && (
        <div className="text-center py-10 bg-zinc-950/40 border border-zinc-800/60 border-dashed rounded-xl">
          <Flame className="w-8 h-8 text-zinc-700 mx-auto mb-3" />
          <p className="text-sm font-medium text-zinc-500 mb-1">No habits tracked yet</p>
          <p className="text-xs text-zinc-700 mb-4">Add a habit to build identity-based weekly consistency.</p>
          <button
            onClick={() => setShowAdd(true)}
            className="px-4 py-2 bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-300 text-sm rounded-lg transition-colors"
          >
            Add your first habit
          </button>
        </div>
      )}

      {/* Good Habits */}
      {goodHabits.length > 0 && (
        <section className="space-y-3">
          {goodHabits.length > 0 && badHabits.length > 0 && (
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
              <span className="text-xs font-semibold text-emerald-500 uppercase tracking-wider">Build</span>
            </div>
          )}
          <div className="overflow-hidden rounded-xl border border-zinc-800/60 bg-zinc-900/40">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-zinc-800 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                  <th scope="col" className="py-2 pl-4 pr-2 font-semibold">Habit</th>
                  <th scope="col" className="hidden sm:table-cell py-2 px-2 font-semibold w-[11rem]">
                    <span className="sr-only">This week</span>
                    <span aria-hidden className="flex gap-1">
                      {DAY_LABELS.map((d, i) => <span key={i} className="w-5 text-center">{d}</span>)}
                    </span>
                  </th>
                  <th scope="col" className="hidden sm:table-cell py-2 px-2 font-semibold">Today</th>
                  <th scope="col" className="py-2 pl-2 pr-3 w-[4.5rem]"><span className="sr-only">Edit or delete</span></th>
                </tr>
              </thead>
              <tbody>
                {goodHabits.map((habit) => (
                  <HabitRow
                  key={habit.id}
                    habit={habit}
                    onLog={handleLog}
                    onSkip={handleSkip}
                    onDelete={handleDelete}
                    onEdit={startEdit}
                    onEditSave={handleEdit}
                    editingId={editingId}
                    editName={editName}
                    editColor={editColor}
                    editWeeklyGoal={editWeeklyGoal}
                    editSaving={editSaving}
                    onEditNameChange={setEditName}
                    onEditColorChange={setEditColor}
                    onEditWeeklyGoalChange={setEditWeeklyGoal}
                    onEditCancel={() => setEditingId(null)}
                    logging={logging}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Bad Habits */}
      {badHabits.length > 0 && (
        <section className="space-y-3">
          {goodHabits.length > 0 && (
            <div className="flex items-center gap-2">
              <AlertOctagon className="w-3.5 h-3.5 text-rose-500" />
              <span className="text-xs font-semibold text-rose-500 uppercase tracking-wider">Break</span>
            </div>
          )}
          <div className="overflow-hidden rounded-xl border border-zinc-800/60 bg-zinc-900/40">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-zinc-800 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                  <th scope="col" className="py-2 pl-4 pr-2 font-semibold">Habit</th>
                  <th scope="col" className="hidden sm:table-cell py-2 px-2 font-semibold">Today</th>
                  <th scope="col" className="py-2 pl-2 pr-3 w-[4.5rem]"><span className="sr-only">Edit or delete</span></th>
                </tr>
              </thead>
              <tbody>
                {badHabits.map((habit) => (
                  <HabitRow
                  key={habit.id}
                    habit={habit}
                    onLog={handleLog}
                    onSkip={handleSkip}
                    onDelete={handleDelete}
                    onEdit={startEdit}
                    onEditSave={handleEdit}
                    editingId={editingId}
                    editName={editName}
                    editColor={editColor}
                    editWeeklyGoal={editWeeklyGoal}
                    editSaving={editSaving}
                    onEditNameChange={setEditName}
                    onEditColorChange={setEditColor}
                    onEditWeeklyGoalChange={setEditWeeklyGoal}
                    onEditCancel={() => setEditingId(null)}
                    logging={logging}
                    isBad
                  />
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}

/* ─── HabitRow ──────────────────────────────────────────────────────────── */
// User-requested (ported from the redesign): habits are a table, one row per habit, with this
// week's seven boxes and today's status as a word or Done / Failed / Skip buttons. Old styling kept.

const DAY_LABELS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

function HabitRow({
  habit, onLog, onSkip, onDelete, onEdit, onEditSave, editingId,
  editName, editColor, editWeeklyGoal, editSaving,
  onEditNameChange, onEditColorChange, onEditWeeklyGoalChange, onEditCancel,
  logging, isBad = false,
}: {
  habit: Habit;
  onLog: (id: string, status: 'success' | 'failed') => void;
  onSkip: (id: string) => void;
  onDelete: (id: string) => void;
  onEdit: (habit: Habit) => void;
  onEditSave: (id: string) => void;
  editingId: string | null;
  editName: string;
  editColor: string;
  editWeeklyGoal: number;
  editSaving: boolean;
  onEditNameChange: (v: string) => void;
  onEditColorChange: (v: string) => void;
  onEditWeeklyGoalChange: (v: number) => void;
  onEditCancel: () => void;
  logging: string | null;
  isBad?: boolean;
}) {
  const isEditing = editingId === habit.id;
  const colors = safeColor(habit.color);
  const weeklyGoal = habit.frequency?.weekly_goal ?? 3;
  const today = userNow();
  const todayStr = getLocalDateStr(today);
  const todayLog = habit.habit_logs.find((l) => getLocalDateStr(new Date(l.logged_at)) === todayStr);

  // Weekly data
  const weekMonday = getWeekStart(today);
  const weekDays = getCurrentWeekDays();
  const weekCompletions = countWeekCompletions(habit, weekMonday);
  const weeklyStreak = calcWeeklyStreak(habit, weeklyGoal);
  const isWeekGoalMet = weekCompletions >= weeklyGoal;

  const isLogging = (s: string) => logging === habit.id + s;
  const spinner = <Loader2 className="w-3.5 h-3.5 animate-spin" />;
  const BTN = 'inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg border border-zinc-700/60 text-zinc-400 transition-all disabled:opacity-50';

  const weekCount = (
    <p className={`mt-1 text-[10px] font-semibold ${isWeekGoalMet ? 'text-emerald-400' : 'text-zinc-500'}`}>
      {weekCompletions}/{weeklyGoal} this week{isWeekGoalMet && ' · ✓ Goal met'}
    </p>
  );

  // Today: the logged status as a word, or the log buttons
  const todayCell = todayLog ? (
    <span className={`text-xs font-semibold ${
      todayLog.status === 'success' ? 'text-emerald-400' : todayLog.status === 'failed' ? 'text-rose-400' : 'text-zinc-500'
    }`}>
      {todayLog.status === 'success'
        ? isBad ? '✓ Stayed clean today' : '✓ Done today'
        : todayLog.status === 'failed'
        ? isBad ? '✗ Gave in today' : '✗ Failed today'
        : '→ Skipped today'}
    </span>
  ) : isBad ? (
    <div className="space-y-1">
      <button
        type="button"
        onClick={() => onLog(habit.id, 'failed')}
        disabled={!!isLogging('failed')}
        className={`${BTN} border-rose-800/50 bg-rose-950/30 text-rose-400 hover:bg-rose-950/60 hover:border-rose-700`}
      >
        {isLogging('failed') ? spinner : <X className="w-3.5 h-3.5" />} Gave in
      </button>
      <p className="text-[10px] text-zinc-600">No action = stayed clean ✓</p>
    </div>
  ) : (
    <div className="flex flex-wrap gap-1.5">
      <button type="button" onClick={() => onLog(habit.id, 'success')} disabled={!!isLogging('success')}
        className={`${BTN} hover:bg-emerald-600/20 hover:text-emerald-400 hover:border-emerald-700/50`}>
        {isLogging('success') ? spinner : <Check className="w-3.5 h-3.5" />} Done
      </button>
      <button type="button" onClick={() => onLog(habit.id, 'failed')} disabled={!!isLogging('failed')}
        className={`${BTN} hover:bg-rose-600/20 hover:text-rose-400 hover:border-rose-700/50`}>
        {isLogging('failed') ? spinner : <X className="w-3.5 h-3.5" />} Failed
      </button>
      <button type="button" onClick={() => onSkip(habit.id)} disabled={!!isLogging('skipped')}
        className={`${BTN} hover:bg-zinc-700/40 hover:text-zinc-200`}>
        {isLogging('skipped') ? spinner : <SkipForward className="w-3.5 h-3.5" />} Skip
      </button>
    </div>
  );

  const weekCells = (
    <div className="flex gap-1">
      {weekDays.map((day, i) => {
        const ds = getLocalDateStr(day);
        const isToday = ds === todayStr;
        const isFuture = day > userNow();
        const log = habit.habit_logs.find((l) => getLocalDateStr(new Date(l.logged_at)) === ds);
        let cell = 'bg-zinc-800/80 border-zinc-800';
        let word = isFuture ? 'not yet' : 'not logged';
        if (!isFuture) {
          if (log?.status === 'success') { cell = `${colors.dot} border-transparent`; word = 'done'; }
          else if (log?.status === 'failed') { cell = 'bg-rose-500/70 border-transparent'; word = 'failed'; }
          else if (log?.status === 'skipped') { cell = 'bg-transparent border-zinc-600'; word = 'skipped'; }
        }
        return (
          <span
            key={i}
            role="img"
            aria-label={`${DAY_LABELS[i]} ${ds}: ${word}${isToday ? ' (today)' : ''}`}
            title={`${ds}: ${word}`}
            className={`block w-5 h-5 rounded-md border ${cell} ${isToday ? 'ring-2 ring-white/30' : ''} transition-colors`}
          />
        );
      })}
    </div>
  );

  const colSpan = isBad ? 3 : 4;

  return (
    <>
      <tr className="group border-b border-zinc-800/60 last:border-b-0 align-top hover:bg-zinc-800/20 transition-colors">
        {/* Habit name + streak; on phones the week and today cells move in here */}
        <td className="py-3 pl-4 pr-2 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <div className={`w-2 h-2 rounded-full flex-shrink-0 ${isBad ? 'bg-rose-500' : colors.dot}`} />
            <span className="text-sm font-semibold text-white leading-snug break-words min-w-0">{habit.name}</span>
          </div>
          {weeklyStreak > 0 && !isBad && (
            <div className="flex items-center gap-1 mt-0.5 pl-4">
              <TrendingUp className="w-3 h-3 text-orange-400 flex-shrink-0" />
              <span className="text-[10px] text-orange-400 font-semibold">🔥 {weeklyStreak}-week streak</span>
            </div>
          )}
          {isBad && weeklyStreak > 0 && (
            <div className="flex items-center gap-1 mt-0.5 pl-4">
              <ShieldCheck className="w-3 h-3 text-emerald-400 flex-shrink-0" />
              <span className="text-[10px] text-emerald-400 font-semibold">{weeklyStreak}-week clean</span>
            </div>
          )}
          <div className="sm:hidden mt-2 pl-4 space-y-2">
            {!isBad && <div>{weekCells}{weekCount}</div>}
            {todayCell}
          </div>
        </td>

        {!isBad && (
          <td className="hidden sm:table-cell py-3 px-2">
            {weekCells}
            {weekCount}
          </td>
        )}

        <td className="hidden sm:table-cell py-3 px-2">{todayCell}</td>

        <td className="py-3 pl-2 pr-3">
          <div className="flex justify-end gap-0.5">
            <button
              type="button"
              onClick={() => onEdit(habit)}
              aria-label={`Edit ${habit.name}`}
              title="Edit"
              className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 text-zinc-600 hover:text-indigo-400 transition-all"
            >
              <Pencil className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => onDelete(habit.id)}
              aria-label={`Delete ${habit.name}`}
              title="Delete"
              className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 text-zinc-600 hover:text-red-400 transition-all"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </td>
      </tr>

      {/* Inline edit form */}
      {isEditing && (
        <tr className="border-b border-zinc-800/60">
          <td colSpan={colSpan} className="px-4 pb-3">
            <div className="max-w-xl p-3 bg-zinc-950/70 border border-zinc-700 rounded-lg space-y-2">
              <input
                autoFocus
                value={editName}
                onChange={(e) => onEditNameChange(e.target.value)}
                className="w-full bg-zinc-900 border border-zinc-700 rounded-lg px-3 py-1.5 text-sm text-white focus:outline-none focus:border-indigo-500"
              />
              {!isBad && (
                <>
                  <div className="flex items-center gap-1.5">
                    {Object.keys(COLOR_MAP).map((c) => (
                      <button
                        key={c}
                        type="button"
                        onClick={() => onEditColorChange(c)}
                        className={`w-4 h-4 rounded-full ${COLOR_MAP[c].dot} transition-all ${
                          editColor === c ? 'ring-2 ring-white/40 ring-offset-1 ring-offset-zinc-950 scale-125' : 'opacity-60 hover:opacity-100'
                        }`}
                      />
                    ))}
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-zinc-500">Weekly goal:</span>
                    <div className="flex items-center gap-1.5 bg-zinc-900 border border-zinc-700 rounded-lg px-2 py-0.5">
                      <button
                        type="button"
                        onClick={() => onEditWeeklyGoalChange(Math.max(1, editWeeklyGoal - 1))}
                        className="w-4 h-4 flex items-center justify-center text-zinc-400 hover:text-white"
                      >−</button>
                      <span className="text-sm font-bold text-white w-4 text-center">{editWeeklyGoal}</span>
                      <button
                        type="button"
                        onClick={() => onEditWeeklyGoalChange(Math.min(7, editWeeklyGoal + 1))}
                        className="w-4 h-4 flex items-center justify-center text-zinc-400 hover:text-white"
                      >+</button>
                    </div>
                    <span className="text-xs text-zinc-600">× / week</span>
                  </div>
                </>
              )}
              <div className="flex gap-2">
                <button
                  onClick={() => onEditSave(habit.id)}
                  disabled={editSaving || !editName.trim()}
                  className="flex items-center gap-1 px-3 py-1 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs rounded-lg"
                >
                  {editSaving ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />} Save
                </button>
                <button onClick={onEditCancel} className="px-3 py-1 bg-zinc-800 hover:bg-zinc-700 text-zinc-400 text-xs rounded-lg">
                  <X className="w-3 h-3" />
                </button>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
