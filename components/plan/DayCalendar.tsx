'use client';

/**
 * Day Plan calendar: one 04:00 → 04:00 day. Ported from the `new-ui` redesign and restyled in
 * the old zinc/indigo look (user-requested: keep the old UI).
 *  - Grey blocks    = Google Calendar events (read-only). A box that clashes with one is warned.
 *  - Dashed boxes   = the plan (plan_blocks). Drag to move (15-minute steps); tap to edit.
 *  - Solid boxes    = what really happened (sittings from time_blocks), drawn OVER the plan, so a
 *                     late start leaves the planned part showing and a long sitting grows past it.
 *  - Running timer  = its sitting grows to now, plus a dotted tail to where the timer will end.
 *  - Overlapping items sit side by side in columns (components/plan/layout.ts).
 *  - Red strips     = unaccounted waking time (07:00–02:00, no focus, break or calendar event).
 *  - Bottom edge    = drag it to make a box longer/shorter; the task's estimate and due date follow.
 *  - Empty time     = drag down over it (mouse) or tap it (phone) to create a task in that slot.
 *                     The new box stays on the grid while you name it: drag it or its bottom edge.
 * Phone: press and hold to drag (a plain swipe scrolls), or tap a box / tray task to type a time.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DndContext, MouseSensor, TouchSensor, useDraggable, useDroppable, useSensor, useSensors, type DragEndEvent,
} from '@dnd-kit/core';
import { AlertTriangle, CalendarClock, Play, RefreshCw, Trash2, X } from 'lucide-react';
import { useTimer } from '@/components/timer/TimerProvider';
import { STATS_CHANGED_EVENT } from '@/lib/statsEvents';
import { PLAN_CHANGED_EVENT, fetchDayPlan, notifyPlanChanged } from '@/lib/plan/client';
import type { DayPlanData, TrayTask } from '@/lib/plan/day';
import type { CalendarEvent } from '@/lib/plan/googleCalendar';
import { layoutColumns, type LayoutSlot } from './layout';
import {
  DAY_MINUTES, WAKE_END_MIN, WAKE_START_MIN, clock, overlapAfter, type BoxView, type Sitting,
} from '@/lib/plan/shared';

const PX_PER_MIN = 1;          // 60 px per hour
const SNAP_MIN = 15;

const LABEL = 'block text-xs font-medium text-zinc-500 mb-1.5';
const FIELD = 'w-full bg-zinc-800 border border-zinc-700/60 rounded-xl px-3 py-2 text-sm text-white focus:outline-none focus:border-indigo-500/60 transition-all';
const BUTTON = 'inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-lg border transition-colors disabled:opacity-50';

const snap = (min: number) => Math.round(min / SNAP_MIN) * SNAP_MIN;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function formatMinutes(m: number): string {
  if (m < 60) return `${m} min`;
  return m % 60 === 0 ? `${m / 60} h` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** "HH:MM" for a minute offset from the 04:00 day start. */
function dayClock(min: number): string {
  const total = (min + 4 * 60) % DAY_MINUTES;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}
function clockToMin(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  const v = h * 60 + m - 4 * 60;
  return v < 0 ? v + DAY_MINUTES : v;
}

// ─── Editing ─────────────────────────────────────────────────────────────────

type Editing =
  | { kind: 'box'; box: BoxView }
  | { kind: 'new'; task: TrayTask }
  | NewSlot;

/** A task being created. Lives in the calendar so the grid box and the form always agree. */
type NewSlot = { kind: 'create'; startMin: number; minutes: number; title: string };

function Editor({ editing, plan, onClose, onSaved, onSlotChange }: {
  editing: Editing;
  plan: DayPlanData;
  onSlotChange: (patch: Partial<NewSlot>) => void;
  onClose: () => void;
  onSaved: () => void;
}) {
  const status = useTimer((s) => s.status);
  const setTask = useTimer((s) => s.setTask);
  const setDuration = useTimer((s) => s.setDuration);
  const startTimer = useTimer((s) => s.startTimer);

  const initialMin = editing.kind === 'box'
    ? Math.round((editing.box.startMs - plan.dayStartMs) / 60_000)
    : clamp(snap((Date.now() - plan.dayStartMs) / 60_000 + SNAP_MIN / 2), 0, DAY_MINUTES - SNAP_MIN);
  const [ownTime, setOwnTime] = useState(dayClock(initialMin));
  const [ownMinutes, setOwnMinutes] = useState(
    editing.kind === 'box' ? editing.box.minutes : editing.kind === 'new' ? editing.task.minutes : 0,
  );
  // User-requested: a new task's name, start and length show on the grid box as they change, so
  // for 'create' the values come from the calendar. Do not move them back into local state.
  const time = editing.kind === 'create' ? dayClock(editing.startMin) : ownTime;
  const minutes = editing.kind === 'create' ? editing.minutes : ownMinutes;
  const newTitle = editing.kind === 'create' ? editing.title : '';
  const setTime = (v: string) => {
    if (editing.kind !== 'create') setOwnTime(v);
    else if (v) onSlotChange({ startMin: clockToMin(v) });
  };
  const setMinutes = (v: number) => (editing.kind === 'create' ? onSlotChange({ minutes: v }) : setOwnMinutes(v));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const creating = editing.kind === 'create';
  const title = editing.kind === 'box' ? editing.box.title : editing.kind === 'new' ? editing.task.title : newTitle.trim();
  const taskId = editing.kind === 'box' ? editing.box.taskId : editing.kind === 'new' ? editing.task.id : '';

  const save = async () => {
    setBusy(true); setError('');
    try {
      const planned_start = new Date(plan.dayStartMs + clockToMin(time) * 60_000).toISOString();
      let res: Response;
      if (editing.kind === 'box') {
        // Changing the minutes here is the same as stretching the box: the task follows (sync_task_day).
        const resized = minutes !== editing.box.minutes;
        res = await fetch(`/api/plan/${editing.box.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ planned_start, planned_minutes: minutes, ...(resized ? { sync_task_day: plan.day } : {}) }) });
      } else if (editing.kind === 'new') {
        res = await fetch('/api/plan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ task_id: taskId, planned_start, planned_minutes: minutes }) });
      } else {
        // Quick create from an empty slot: a new task due that day, sized to the slot, then its box.
        const made = await fetch('/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, estimated_minutes: minutes, due_date: plan.day }) });
        const madeData = await made.json();
        if (!made.ok) throw new Error(madeData.error ?? 'Could not create the task');
        res = await fetch('/api/plan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ task_id: madeData.task.id, planned_start, planned_minutes: minutes }) });
        window.dispatchEvent(new Event('dayly-refresh-tasks'));
      }
      if (!res.ok) throw new Error((await res.json()).error ?? 'Could not save');
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (editing.kind !== 'box') return;
    setBusy(true);
    const res = await fetch(`/api/plan/${editing.box.id}`, { method: 'DELETE' });
    setBusy(false);
    if (res.ok) onSaved(); else setError('Could not remove');
  };

  // The box's size becomes the session length: the plan says how long, the timer holds you to it.
  const focusNow = async () => {
    setTask({ id: taskId, title, estimated_minutes: minutes, elapsed_minutes: 0 });
    setDuration(minutes);
    await startTimer({ id: taskId, title, estimated_minutes: minutes, elapsed_minutes: 0 });
    onSaved();
  };

  return (
    // A new task's form floats, so opening it does not push the calendar (and the new box) away.
    <div
      className={`p-4 border border-indigo-500/40 rounded-xl ${creating ? 'fixed z-50 bottom-4 inset-x-4 sm:left-auto sm:w-80 bg-zinc-900 shadow-2xl shadow-black/60' : 'mb-4 bg-zinc-900/80'}`}
      role="dialog"
      aria-label={`Plan ${title}`}
    >
      <div className="flex items-start justify-between gap-3 mb-3">
        {creating ? (
          <input
            autoFocus
            value={newTitle}
            onChange={(e) => onSlotChange({ title: e.target.value })}
            onKeyDown={(e) => { if (e.key === 'Enter' && newTitle.trim() && !busy) save(); }}
            placeholder="New task title"
            aria-label="New task title"
            className={`${FIELD} flex-1`}
          />
        ) : (
          <p className="text-sm font-semibold text-white leading-snug min-w-0 break-words">{title}</p>
        )}
        <button type="button" onClick={onClose} aria-label="Close" className="p-1 rounded-lg text-zinc-500 hover:text-white hover:bg-zinc-800 transition-colors">
          <X className="w-4 h-4" />
        </button>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label htmlFor="plan-start" className={LABEL}>Start</label>
          <input id="plan-start" type="time" step={900} value={time} onChange={(e) => setTime(e.target.value)} className={FIELD} />
        </div>
        <div>
          <label htmlFor="plan-minutes" className={LABEL}>Minutes</label>
          <input id="plan-minutes" type="number" min={5} max={720} step={5} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} className={FIELD} />
        </div>
      </div>
      {error && <p className="mt-2 text-xs text-rose-400">{error}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" disabled={busy || !time || minutes < 1 || (creating && !newTitle.trim())} onClick={save} className={`${BUTTON} bg-indigo-600 border-indigo-600 text-white hover:bg-indigo-500`}>
          {editing.kind === 'box' ? 'Save' : creating ? 'Create task' : 'Put on calendar'}
        </button>
        {editing.kind === 'box' && status === 'idle' && (
          <button type="button" disabled={busy} onClick={focusNow} className={`${BUTTON} border-zinc-700 text-zinc-300 hover:bg-zinc-800 hover:text-white`}>
            <Play className="w-3.5 h-3.5" /> Focus now
          </button>
        )}
        {editing.kind === 'box' && (
          <button type="button" disabled={busy} onClick={remove} className={`${BUTTON} border-zinc-700 text-rose-400 hover:bg-rose-950/40 hover:border-rose-700/60`}>
            <Trash2 className="w-3.5 h-3.5" /> Remove
          </button>
        )}
      </div>
    </div>
  );
}

// ─── Grid pieces ─────────────────────────────────────────────────────────────

/** Absolute position inside the lane for [startMs, endMs) in a layout slot. */
function place(slot: LayoutSlot | undefined, startMs: number, endMs: number, dayStartMs: number, minPx = 18) {
  const s = slot ?? { left: 0, width: 1 };
  return {
    top: ((startMs - dayStartMs) / 60_000) * PX_PER_MIN,
    height: Math.max(((endMs - startMs) / 60_000) * PX_PER_MIN, minPx),
    left: `calc(${s.left * 100}% + 1px)`,
    width: `calc(${s.width * 100}% - 3px)`,
  };
}

const heightOf = (startMs: number, endMs: number) => ((endMs - startMs) / 60_000) * PX_PER_MIN;

/** Title on the first line, time under it when there is room; one line when short. */
function BlockText({ title, sub, heightPx, subTone = '' }: { title: string; sub: string; heightPx: number; subTone?: string }) {
  if (heightPx < 34) {
    return (
      <span className="block text-[11px] font-semibold leading-[15px] truncate">
        {title}<span className={`font-normal opacity-80 ${subTone}`}>, {sub}</span>
      </span>
    );
  }
  return (
    <>
      <span className="block text-xs font-semibold leading-4 truncate">{title}</span>
      <span className={`block text-[11px] leading-[15px] truncate opacity-80 ${subTone}`}>{sub}</span>
    </>
  );
}

/** A Google Calendar event: not clickable, so dragging over it still reaches the lane. */
function EventBlock({ event, slot, plan }: { event: CalendarEvent; slot: LayoutSlot | undefined; plan: DayPlanData }) {
  const tz = plan.timeZone;
  return (
    <div
      className="absolute z-[5] overflow-hidden rounded-md border border-zinc-700 bg-zinc-800/80 px-1.5 py-0.5 text-zinc-200 pointer-events-none"
      style={place(slot, event.startMs, event.endMs, plan.dayStartMs)}
    >
      <BlockText
        title={event.title}
        sub={`${clock(event.startMs, tz)}–${clock(event.endMs, tz)}`}
        heightPx={heightOf(event.startMs, event.endMs)}
        subTone="text-zinc-400"
      />
    </div>
  );
}

/**
 * A plan box. Not started: dashed outline with its name, draggable. Started: only the dashed
 * outline stays (the "ghost"); the sitting is drawn over it in the same column.
 */
function PlanBoxBlock({ box, slot, plan, warn, onOpen, minutesOverride, onResizeStart }: {
  box: BoxView; slot: LayoutSlot | undefined; plan: DayPlanData; warn: string | null; onOpen: () => void;
  /** Live length while the bottom edge is being dragged. */
  minutesOverride: number | null;
  onResizeStart: (e: React.PointerEvent) => void;
}) {
  const started = box.status === 'started';
  const resizing = minutesOverride !== null;
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({ id: `box:${box.id}`, data: { box }, disabled: started || resizing });
  const endMs = box.startMs + (minutesOverride ?? box.minutes) * 60_000;
  const tz = plan.timeZone;
  const tone =
    started ? 'border-zinc-700'
    : box.status === 'missed' ? 'border-rose-500/70 text-rose-300 bg-rose-950/20'
    : box.status === 'due' ? 'border-amber-400 text-white bg-amber-500/10'
    : 'border-indigo-400/70 text-zinc-100 bg-indigo-500/10';
  const word = box.status === 'missed' ? ' · Missed' : box.status === 'due' ? ' · Due now' : '';
  const height = heightOf(box.startMs, endMs);

  return (
    <button
      ref={setNodeRef}
      type="button"
      {...listeners}
      {...attributes}
      onClick={onOpen}
      className={`group/box absolute z-10 overflow-hidden rounded-md border-2 border-dashed px-1.5 py-0.5 text-left ${started ? 'cursor-pointer' : 'cursor-grab active:cursor-grabbing'} ${tone} ${isDragging || resizing ? 'z-30 shadow-xl shadow-black/50' : ''}`}
      style={{ ...place(slot, box.startMs, endMs, plan.dayStartMs, 20), transform: transform ? `translate3d(0, ${transform.y}px, 0)` : undefined }}
      aria-label={`${box.title}, planned ${clock(box.startMs, tz)} for ${box.minutes} minutes${started ? ', started' : ''}. Tap to edit${started ? '' : ', drag to move'}.`}
    >
      {!started && (
        <>
          <BlockText
            title={box.parentTitle ? `${box.title} · ${box.parentTitle}` : box.title}
            sub={`${clock(box.startMs, tz)}–${clock(endMs, tz)}${word}`}
            heightPx={height}
            subTone={box.status === 'due' ? 'text-amber-300 font-semibold' : ''}
          />
          {warn && height >= 50 && (
            <span className="mt-0.5 flex items-center gap-1 text-[11px] font-semibold text-rose-400 leading-tight">
              <AlertTriangle className="w-3 h-3 shrink-0" /> <span className="truncate">{warn}</span>
            </span>
          )}
          {warn && height < 50 && (
            <span className="absolute right-1 top-1 text-rose-400" title={warn}>
              <AlertTriangle className="w-3.5 h-3.5" aria-label={warn} />
            </span>
          )}
          {/* Bottom edge: drag to resize (like Google Calendar). Stops the move-drag and the tap. */}
          <span
            role="separator"
            aria-orientation="horizontal"
            aria-label={`Drag to change how long ${box.title} takes`}
            onPointerDown={(e) => { e.stopPropagation(); onResizeStart(e); }}
            // dnd-kit's move-drag starts on mousedown/touchstart, so those must stop here too.
            onMouseDown={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className="absolute inset-x-0 bottom-0 h-2 cursor-ns-resize touch-none flex items-end justify-center"
          >
            <span className="mb-0.5 h-0.5 w-6 rounded-full bg-current opacity-0 group-hover/box:opacity-60 transition-opacity" />
          </span>
        </>
      )}
    </button>
  );
}

/** What really happened. Solid; drawn over its box's ghost when it started one. Tap opens that box. */
function SittingBlock({ sitting, box, slot, plan, tailEndMs, onOpen }: {
  sitting: Sitting; box: BoxView | null; slot: LayoutSlot | undefined; plan: DayPlanData; tailEndMs: number | null; onOpen: (() => void) | null;
}) {
  const tz = plan.timeZone;
  const pos = place(slot, sitting.startMs, sitting.endMs, plan.dayStartMs, 6);
  const mins = Math.round((sitting.endMs - sitting.startMs) / 60_000);
  const late = box?.lateMinutes != null && box.lateMinutes > 5 ? ` · ${box.lateMinutes} min late` : '';
  const sub = `${clock(sitting.startMs, tz)}–${sitting.running ? 'now' : clock(sitting.endMs, tz)} · ${mins} min${box ? late : ' · unplanned'}`;
  const tailHeight = tailEndMs && tailEndMs > sitting.endMs ? heightOf(sitting.endMs, tailEndMs) : 0;

  return (
    <>
      <button
        type="button"
        onClick={onOpen ?? undefined}
        disabled={!onOpen}
        className={`absolute z-20 overflow-hidden rounded-md px-1.5 py-0.5 text-left disabled:cursor-default ${box ? 'bg-indigo-600 text-white' : 'bg-zinc-600 text-white'}`}
        style={pos}
        aria-label={`${sitting.title}: ${sub}`}
      >
        {pos.height >= 15 && <BlockText title={sitting.title} sub={sub} heightPx={pos.height} />}
      </button>
      {tailHeight > 0 && (
        <div
          className="absolute z-20 rounded-b-md border-2 border-t-0 border-dotted border-indigo-400 pointer-events-none"
          style={{ top: pos.top + pos.height, height: tailHeight, left: pos.left, width: pos.width }}
          aria-hidden
        />
      )}
    </>
  );
}

/**
 * The task being created, drawn on the grid until it is saved or closed. Drag it to move it,
 * drag its bottom edge to change its length. touch-none: a finger drag moves it, not the page.
 */
function NewSlotBlock({ slot, onGrab }: { slot: NewSlot; onGrab: (mode: 'move' | 'resize') => (e: React.PointerEvent) => void }) {
  const height = Math.max(slot.minutes * PX_PER_MIN, 20);
  return (
    <div
      onPointerDown={onGrab('move')}
      className="absolute inset-x-0 z-30 overflow-hidden rounded-md border-2 border-indigo-400 bg-indigo-600/60 px-1.5 py-0.5 text-white shadow-xl shadow-black/50 cursor-grab active:cursor-grabbing touch-none select-none"
      style={{ top: slot.startMin * PX_PER_MIN, height }}
    >
      <BlockText
        title={slot.title.trim() || 'New task'}
        sub={`${dayClock(slot.startMin)}–${dayClock(slot.startMin + slot.minutes)}`}
        heightPx={height}
      />
      <span
        role="separator"
        aria-orientation="horizontal"
        aria-label="Drag to change how long the new task takes"
        onPointerDown={onGrab('resize')}
        className="absolute inset-x-0 bottom-0 h-2 cursor-ns-resize flex items-end justify-center"
      >
        <span className="mb-0.5 h-0.5 w-6 rounded-full bg-white/70" />
      </span>
    </div>
  );
}

function TrayChip({ task, onOpen }: { task: TrayTask; onOpen: () => void }) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({ id: `tray:${task.id}`, data: { task } });
  return (
    <button
      ref={setNodeRef}
      type="button"
      {...listeners}
      {...attributes}
      onClick={onOpen}
      className={`shrink-0 max-w-[16rem] rounded-lg border border-dashed border-zinc-700 bg-zinc-900/50 px-2.5 py-1.5 text-left hover:border-indigo-500/60 cursor-grab active:cursor-grabbing transition-colors ${isDragging ? 'relative z-40 bg-zinc-800 shadow-xl shadow-black/50' : ''}`}
      style={{ transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined }}
      aria-label={`${task.title}, ${task.minutes} minutes, not planned. Tap to set a time, or drag onto the day.`}
    >
      <span className="block text-sm font-medium text-white truncate">{task.title}</span>
      <span className="block text-[11px] text-zinc-500 truncate">
        {formatMinutes(task.minutes)}{task.parentTitle ? ` · ${task.parentTitle}` : ''}{task.dueDate ? ` · due ${task.dueDate.slice(5)}` : ''}
      </span>
    </button>
  );
}

function Grid({ children, gridRef }: { children: React.ReactNode; gridRef: React.RefObject<HTMLDivElement | null> }) {
  const { setNodeRef, isOver } = useDroppable({ id: 'grid' });
  return (
    <div
      ref={(el) => { setNodeRef(el); gridRef.current = el; }}
      className={`relative ${isOver ? 'outline-2 outline-dashed outline-indigo-500' : ''}`}
      style={{ height: DAY_MINUTES * PX_PER_MIN }}
    >
      {children}
    </div>
  );
}

// ─── Calendar ────────────────────────────────────────────────────────────────

export default function DayCalendar({ tall = false }: { tall?: boolean }) {
  const [plan, setPlan] = useState<DayPlanData | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<Editing | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const gridRef = useRef<HTMLDivElement | null>(null);
  const laneRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Bottom-edge resize in progress: which box, where the pointer started, live length.
  const [resize, setResize] = useState<{ box: BoxView; startY: number; minutes: number } | null>(null);
  // Drag-to-create in progress over empty time (mouse): anchor minute and current minute.
  const [draft, setDraft] = useState<{ anchor: number; current: number } | null>(null);
  // The click the browser sends after a resize/create drag ends must not open an editor.
  const swallowClick = useRef(false);
  const endGesture = () => { swallowClick.current = true; window.setTimeout(() => { swallowClick.current = false; }, 0); };
  const scrolledOnce = useRef(false);
  // Moving or resizing the not-yet-saved box: what it was when the pointer went down.
  const [grab, setGrab] = useState<{ mode: 'move' | 'resize'; startY: number; startMin: number; minutes: number } | null>(null);
  const changeSlot = useCallback((patch: Partial<NewSlot>) => {
    setEditing((e) => (e?.kind === 'create' ? { ...e, ...patch } : e));
  }, []);
  // Picking another slot while the form is open keeps the name already typed.
  const openSlot = (startMin: number, minutes: number) => {
    setEditing((e) => ({ kind: 'create', startMin, minutes, title: e?.kind === 'create' ? e.title : '' }));
  };

  const status = useTimer((s) => s.status);
  const isBreak = useTimer((s) => s.isBreak);
  const mode = useTimer((s) => s.mode);
  const remaining = useTimer((s) => s.remaining);
  const timerTask = useTimer((s) => s.task);

  const [refreshing, setRefreshing] = useState(false);
  const load = useCallback((fresh = false) =>
    fetchDayPlan(fresh)
      .then((p) => { setPlan(p); setError(''); setNowMs(Date.now()); })
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load the day plan')),
  []);
  // Refresh button: re-read Google Calendar now instead of the server's 10-minute copy.
  const refresh = () => {
    setRefreshing(true);
    load(true).finally(() => setRefreshing(false));
  };

  useEffect(() => {
    const reload = () => { load(); };
    reload();
    const id = window.setInterval(reload, 60_000);
    window.addEventListener(PLAN_CHANGED_EVENT, reload);
    window.addEventListener(STATS_CHANGED_EVENT, reload);
    return () => {
      window.clearInterval(id);
      window.removeEventListener(PLAN_CHANGED_EVENT, reload);
      window.removeEventListener(STATS_CHANGED_EVENT, reload);
    };
  }, [load]);
  // A timer starting or stopping here changes the sittings.
  useEffect(() => { load(); }, [status, load]);
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, []);

  // Open on "now", an hour above it.
  useEffect(() => {
    if (!plan || scrolledOnce.current || !scrollRef.current) return;
    scrolledOnce.current = true;
    scrollRef.current.scrollTop = Math.max(0, ((nowMs - plan.dayStartMs) / 60_000 - 60) * PX_PER_MIN);
  }, [plan, nowMs]);

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    // Hold to drag on touch screens, so a normal swipe still scrolls the day.
    useSensor(TouchSensor, { activationConstraint: { delay: 300, tolerance: 8 } }),
  );

  const changed = () => { setEditing(null); notifyPlanChanged(); };

  // ── Resize: follow the pointer, snap to 15 min, save on release (task follows the box) ──
  const startResize = (box: BoxView) => (e: React.PointerEvent) => {
    e.preventDefault();
    setEditing(null);
    setResize({ box, startY: e.clientY, minutes: box.minutes });
  };
  useEffect(() => {
    if (!resize || !plan) return;
    const startMin = (resize.box.startMs - plan.dayStartMs) / 60_000;
    const onMove = (e: PointerEvent) => {
      const raw = resize.box.minutes + (e.clientY - resize.startY) / PX_PER_MIN;
      const minutes = clamp(snap(raw), SNAP_MIN, DAY_MINUTES - startMin);
      setResize((r) => (r && r.minutes !== minutes ? { ...r, minutes } : r));
    };
    const onUp = async () => {
      const { box, minutes } = resize;
      endGesture();
      setResize(null);
      if (minutes === box.minutes) return;
      setPlan((p) => p && { ...p, boxes: p.boxes.map((b) => (b.id === box.id ? { ...b, minutes } : b)) });
      await fetch(`/api/plan/${box.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planned_minutes: minutes, sync_task_day: plan.day }),
      });
      notifyPlanChanged();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [resize, plan]);

  // ── Create: drag down over empty time with a mouse, or tap it on a phone ──
  const minuteAt = (clientY: number) => {
    const top = laneRef.current?.getBoundingClientRect().top ?? 0;
    return clamp((clientY - top) / PX_PER_MIN, 0, DAY_MINUTES - SNAP_MIN);
  };
  const onLanePointerDown = (e: React.PointerEvent) => {
    if (e.target !== e.currentTarget || resize) return; // only empty time, not a box
    if (e.pointerType !== 'mouse') return; // touch: a swipe must scroll; a tap is handled in onLaneClick
    e.preventDefault();
    const m = Math.floor(minuteAt(e.clientY) / SNAP_MIN) * SNAP_MIN;
    setDraft({ anchor: m, current: m });
  };
  const onLaneClick = (e: React.MouseEvent) => {
    if (e.target !== e.currentTarget || draft) return;
    const pointerType = (e.nativeEvent as PointerEvent).pointerType;
    if (pointerType === 'mouse') return; // mouse creation goes through the drag
    const m = Math.floor(minuteAt(e.clientY) / SNAP_MIN) * SNAP_MIN;
    openSlot(m, 30);
  };
  useEffect(() => {
    if (!draft) return;
    const onMove = (e: PointerEvent) => {
      const m = Math.floor(minuteAt(e.clientY) / SNAP_MIN) * SNAP_MIN;
      setDraft((d) => (d && d.current !== m ? { ...d, current: m } : d));
    };
    const onUp = () => {
      const start = Math.min(draft.anchor, draft.current);
      const end = Math.max(draft.anchor, draft.current) + SNAP_MIN;
      endGesture();
      setDraft(null);
      // A plain click (no drag) gives a 30-minute slot.
      const minutes = end - start <= SNAP_MIN ? 30 : end - start;
      openSlot(start, minutes);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [draft]);

  // ── The new box: drag to move, drag its bottom edge to resize (15-minute steps) ──
  const grabSlot = (mode: 'move' | 'resize') => (e: React.PointerEvent) => {
    if (editing?.kind !== 'create') return;
    e.preventDefault(); // keeps the cursor in the title field
    e.stopPropagation();
    setGrab({ mode, startY: e.clientY, startMin: editing.startMin, minutes: editing.minutes });
  };
  useEffect(() => {
    if (!grab) return;
    const onMove = (e: PointerEvent) => {
      const delta = (e.clientY - grab.startY) / PX_PER_MIN;
      if (grab.mode === 'move') {
        changeSlot({ startMin: clamp(snap(grab.startMin + delta), 0, DAY_MINUTES - grab.minutes) });
      } else {
        changeSlot({ minutes: clamp(snap(grab.minutes + delta), SNAP_MIN, DAY_MINUTES - grab.startMin) });
      }
    };
    const onUp = () => { endGesture(); setGrab(null); };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [grab, changeSlot]);

  const onDragEnd = async (event: DragEndEvent) => {
    if (!plan) return;
    const box = event.active.data.current?.box as BoxView | undefined;
    const task = event.active.data.current?.task as TrayTask | undefined;
    if (box) {
      const delta = Math.round(event.delta.y / PX_PER_MIN);
      if (Math.abs(delta) < 5) return;
      const startMin = clamp(snap((box.startMs - plan.dayStartMs) / 60_000 + delta), 0, DAY_MINUTES - box.minutes);
      const planned_start = new Date(plan.dayStartMs + startMin * 60_000).toISOString();
      // Optimistic: move it now, the server confirms on reload.
      setPlan({ ...plan, boxes: plan.boxes.map((b) => (b.id === box.id ? { ...b, startMs: Date.parse(planned_start) } : b)) });
      await fetch(`/api/plan/${box.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ planned_start }) });
      notifyPlanChanged();
      return;
    }
    if (task && event.over?.id === 'grid' && gridRef.current) {
      const dropped = event.active.rect.current.translated;
      if (!dropped) return;
      const offset = (dropped.top - gridRef.current.getBoundingClientRect().top) / PX_PER_MIN;
      const startMin = clamp(snap(offset), 0, DAY_MINUTES - task.minutes);
      await fetch('/api/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task_id: task.id, planned_start: new Date(plan.dayStartMs + startMin * 60_000).toISOString(), planned_minutes: task.minutes }),
      });
      notifyPlanChanged();
    }
  };

  // Where the timer running on THIS device will end (pomodoro only; a stopwatch has no end).
  const running = status === 'running' || status === 'paused';
  const projectedEndMs = running && !isBreak && mode === 'pomodoro' ? nowMs + remaining * 1000 : null;
  const runningSitting = plan?.sittings.find((s) => s.running) ?? null;

  // Overlap warnings (warning only, nothing moves): boxes that overlap each other, and the
  // running session's projected end running into the next box.
  const warnings = useMemo(() => {
    const map = new Map<string, string>();
    if (!plan) return { byBox: map, running: null as string | null };
    const tz = plan.timeZone;
    for (const b of plan.boxes) {
      if (b.status === 'started' || b.status === 'missed') continue;
      const endMs = b.startMs + b.minutes * 60_000;
      const hit = overlapAfter(plan.boxes, b.startMs - 1, endMs, b.id);
      const clash = plan.events.find((e) => e.startMs < endMs && e.endMs > b.startMs);
      if (hit && hit.startMs > b.startMs) map.set(b.id, `Runs into ${hit.title} at ${clock(hit.startMs, tz)}`);
      else if (clash) map.set(b.id, `Clashes with ${clash.title} (${clock(clash.startMs, tz)})`);
    }
    let runningWarn: string | null = null;
    if (runningSitting && projectedEndMs) {
      const hit = overlapAfter(plan.boxes, runningSitting.startMs, projectedEndMs, runningSitting.boxId);
      if (hit && hit.startMs > nowMs - 60_000) {
        const over = Math.round((projectedEndMs - hit.startMs) / 60_000);
        runningWarn = `This session ends ${clock(projectedEndMs, tz)}: ${over} min into ${hit.title} (planned ${clock(hit.startMs, tz)}).`;
      }
    }
    return { byBox: map, running: runningWarn };
  }, [plan, runningSitting, projectedEndMs, nowMs]);

  // Columns for everything on the grid. A started box and its sitting (plus a running tail)
  // share one column, so real work is drawn over its own plan, never over a neighbour.
  const tailFor = useCallback(
    (s: Sitting) => (s.running && (!timerTask || timerTask.title === s.title) ? projectedEndMs : null),
    [timerTask, projectedEndMs],
  );
  const slots = useMemo(() => {
    if (!plan) return new Map<string, LayoutSlot>();
    const sittingByKey = new Map(plan.sittings.map((s) => [s.key, s]));
    const items = [
      ...plan.events.map((e, i) => ({ key: `ev:${i}`, startMs: e.startMs, endMs: e.endMs })),
      ...plan.boxes.map((b) => {
        const s = b.sittingKey ? sittingByKey.get(b.sittingKey) : undefined;
        const ends = [b.startMs + b.minutes * 60_000, s?.endMs ?? 0, (s ? tailFor(s) : null) ?? 0];
        return { key: `box:${b.id}`, startMs: Math.min(b.startMs, s?.startMs ?? b.startMs), endMs: Math.max(...ends) };
      }),
      ...plan.sittings.filter((s) => !s.boxId).map((s) => ({ key: s.key, startMs: s.startMs, endMs: Math.max(s.endMs, tailFor(s) ?? 0) })),
    ];
    return layoutColumns(items, 20 * 60_000);
  }, [plan, tailFor]);

  const nowTop = plan ? ((nowMs - plan.dayStartMs) / 60_000) * PX_PER_MIN : 0;
  const showNow = plan ? nowMs >= plan.dayStartMs && nowMs < plan.dayStartMs + DAY_MINUTES * 60_000 : false;

  return (
    <section aria-label="Day plan" className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 mb-4">
        <div className="flex items-center gap-2 min-w-0">
          <CalendarClock className="w-5 h-5 text-indigo-400" />
          <h2 className="text-base font-bold text-white">Day plan</h2>
          {plan && (
            <span className="text-xs text-zinc-500">
              {new Date(`${plan.day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })}
            </span>
          )}
        </div>
        {plan && (
          <div className="flex items-center gap-2">
            <span className="text-xs px-2.5 py-1 rounded-full border border-zinc-800 bg-zinc-900/60">
              <span className={`font-semibold ${plan.unaccounted.minutes >= 60 ? 'text-rose-400' : 'text-zinc-300'}`}>{formatMinutes(plan.unaccounted.minutes)}</span>
              <span className="text-zinc-500"> unaccounted</span>
            </span>
            <button
              type="button"
              onClick={refresh}
              disabled={refreshing}
              className={`${BUTTON} border-zinc-700 text-zinc-300 hover:bg-zinc-800 hover:text-white`}
              title="Re-read your Google calendars now (otherwise every 10 minutes)"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} /> Refresh
            </button>
          </div>
        )}
      </div>

      {error && <p className="py-3 text-sm text-rose-400">{error}</p>}
      {plan?.eventsError && <p className="pb-2 text-xs text-rose-400">{plan.eventsError}. Showing the plan without your calendar events.</p>}
      {!plan && !error && <p className="py-6 text-sm text-zinc-500">Loading the day…</p>}

      {plan && (
        <DndContext sensors={sensors} onDragEnd={onDragEnd}>
          {editing && (
            <Editor
              key={editing.kind === 'box' ? editing.box.id : editing.kind === 'new' ? editing.task.id : 'create'}
              editing={editing}
              plan={plan}
              onSlotChange={changeSlot}
              onClose={() => setEditing(null)}
              onSaved={changed}
            />
          )}

          {warnings.running && (
            <p className="mb-3 flex items-start gap-2 rounded-xl border border-rose-700/60 bg-rose-950/40 px-3 py-2 text-sm text-rose-300" role="alert">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" /> {warnings.running}
            </p>
          )}

          <div className="mb-4">
            <span className={LABEL}>Not planned yet{plan.tray.length ? ` (${plan.tray.length})` : ''}: tap to set a time, or drag onto the day. Drag over empty time to create a new task; drag a box&apos;s bottom edge to resize it.</span>
            {plan.tray.length === 0
              ? <p className="text-sm text-zinc-600">Every open task has a place today.</p>
              : (
                <div className="flex gap-2 overflow-x-auto pb-1">
                  {plan.tray.map((t) => <TrayChip key={t.id} task={t} onOpen={() => setEditing({ kind: 'new', task: t })} />)}
                </div>
              )}
          </div>

          <div
            ref={scrollRef}
            onClickCapture={(e) => { if (swallowClick.current) { e.stopPropagation(); e.preventDefault(); } }}
            className={`overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-950/60 ${tall ? 'max-h-[75vh]' : 'max-h-[560px]'}`}
          >
            <Grid gridRef={gridRef}>
              {/* Outside the waking window (before 07:00, after 02:00) */}
              <div className="absolute inset-x-0 top-0 bg-zinc-900/50" style={{ height: WAKE_START_MIN * PX_PER_MIN }} aria-hidden />
              <div className="absolute inset-x-0 bg-zinc-900/50" style={{ top: WAKE_END_MIN * PX_PER_MIN, height: (DAY_MINUTES - WAKE_END_MIN) * PX_PER_MIN }} aria-hidden />

              {/* Hour lines start right of the gutter; labels sit on their line */}
              {Array.from({ length: 24 }, (_, i) => (
                <div key={i} className="absolute inset-x-0 pointer-events-none" style={{ top: i * 60 * PX_PER_MIN }} aria-hidden>
                  <div className="absolute left-14 right-0 border-t border-zinc-800/80" />
                  {i > 0 && (
                    <span className="absolute left-0 w-12 -translate-y-1/2 pr-1 text-right text-[11px] font-medium text-zinc-600 tabular-nums">
                      {dayClock(i * 60)}
                    </span>
                  )}
                </div>
              ))}
              <div className="absolute top-0 bottom-0 left-14 border-l border-zinc-800/80 pointer-events-none" aria-hidden />

              {/* Unaccounted gaps: a strip on the right edge */}
              {plan.unaccounted.gaps.map((g) => (
                <div
                  key={g.startMs}
                  className="absolute right-0 w-1 rounded-full bg-rose-500/70"
                  style={{ top: ((g.startMs - plan.dayStartMs) / 60_000) * PX_PER_MIN, height: ((g.endMs - g.startMs) / 60_000) * PX_PER_MIN }}
                  title={`Unaccounted ${clock(g.startMs, plan.timeZone)}–${clock(g.endMs, plan.timeZone)}`}
                />
              ))}

              {/* The lane: everything with a time, laid out in columns */}
              <div
                ref={laneRef}
                onPointerDown={onLanePointerDown}
                onClick={onLaneClick}
                className="absolute inset-y-0 left-14 right-2 cursor-crosshair"
                title="Drag over empty time to create a task"
              >
                {draft && (() => {
                  const start = Math.min(draft.anchor, draft.current);
                  const end = Math.max(draft.anchor, draft.current) + SNAP_MIN;
                  return (
                    <div
                      className="absolute inset-x-0 z-30 rounded-md border-2 border-indigo-400 bg-indigo-500/25 px-1.5 py-0.5 text-[11px] font-semibold text-indigo-100 pointer-events-none"
                      style={{ top: start * PX_PER_MIN, height: (end - start) * PX_PER_MIN }}
                      aria-hidden
                    >
                      New task · {dayClock(start)}–{dayClock(end)}
                    </div>
                  );
                })()}

                {plan.events.map((e, i) => (
                  <EventBlock key={`ev:${i}`} event={e} slot={slots.get(`ev:${i}`)} plan={plan} />
                ))}

                {editing?.kind === 'create' && !draft && <NewSlotBlock slot={editing} onGrab={grabSlot} />}

                {plan.boxes.map((b) => (
                  <PlanBoxBlock
                    key={b.id}
                    box={b}
                    slot={slots.get(`box:${b.id}`)}
                    plan={plan}
                    warn={warnings.byBox.get(b.id) ?? null}
                    onOpen={() => setEditing({ kind: 'box', box: b })}
                    minutesOverride={resize?.box.id === b.id ? resize.minutes : null}
                    onResizeStart={startResize(b)}
                  />
                ))}

                {plan.sittings.map((s) => {
                  const box = s.boxId ? plan.boxes.find((b) => b.id === s.boxId) ?? null : null;
                  return (
                    <SittingBlock
                      key={s.key}
                      sitting={s}
                      box={box}
                      slot={slots.get(box ? `box:${box.id}` : s.key)}
                      plan={plan}
                      tailEndMs={tailFor(s)}
                      onOpen={box ? () => setEditing({ kind: 'box', box }) : null}
                    />
                  );
                })}
              </div>

              {showNow && (
                <div className="absolute left-14 right-0 z-30 h-0.5 bg-rose-500 pointer-events-none" style={{ top: nowTop }} aria-hidden>
                  <span className="absolute -left-1.5 -top-[5px] w-3 h-3 rounded-full bg-rose-500" />
                </div>
              )}
            </Grid>
          </div>
        </DndContext>
      )}
    </section>
  );
}
