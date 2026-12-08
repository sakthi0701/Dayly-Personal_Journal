/**
 * lib/plan/googleCalendar.ts — read-only Google Calendar events for the Day Plan (server only).
 *
 * Source: the calendar's private iCal address (Google Calendar → Settings → your calendar →
 * "Secret address in iCal format"), one env var per calendar: GOOGLE_CALENDAR_ICS_URL, or
 * numbered GOOGLE_CALENDAR_ICS_URL1, _URL2 … (the owner has four calendars). Each URL is a
 * password to that calendar: keep it server-side, never in localStorage or a query string.
 * None set → the feature is off and the plan has no events.
 *
 * Parsed with ical.js (Mozilla's iCal parser): it expands repeating events (daily Gym) and
 * converts each event's own time zone. All-day events (birthdays, "1 pending task") are skipped:
 * they don't block time. Writing to Google Calendar is out of scope (needs OAuth; deferred).
 */

import ICAL from 'ical.js';
import type { Interval } from './shared';

export interface CalendarEvent extends Interval {
  title: string;
}

export interface CalendarEventsResult {
  events: CalendarEvent[];
  /** Why events are missing, shown on the calendar; null when fine or switched off. */
  error: string | null;
}

/** At most one fetch per 10 minutes per calendar; the calendar's refresh button skips this. */
const CACHE_MS = 10 * 60_000;
/** Stop expanding a repeating event after this many occurrences (a daily event since 2015 is ~4 000). */
const MAX_OCCURRENCES = 6000;

const cache = new Map<string, { fetchedAt: number; root: ICAL.Component }>();

/** Every configured calendar URL: GOOGLE_CALENDAR_ICS_URL plus any numbered ones, in name order. */
function calendarUrls(): string[] {
  return Object.keys(process.env)
    .filter((k) => /^GOOGLE_CALENDAR_ICS_URL\d*$/.test(k))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((k) => process.env[k]?.trim() ?? '')
    .filter(Boolean);
}

async function loadCalendar(url: string, fresh: boolean): Promise<ICAL.Component> {
  const hit = cache.get(url);
  if (!fresh && hit && Date.now() - hit.fetchedAt < CACHE_MS) return hit.root;
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Google Calendar answered ${res.status}`);
  const root = new ICAL.Component(ICAL.parse(await res.text()));
  // Register the calendar's own zone definitions so zoned times convert correctly.
  for (const tz of root.getAllSubcomponents('vtimezone')) {
    const id = tz.getFirstPropertyValue('tzid');
    if (typeof id === 'string' && !ICAL.TimezoneService.has(id)) ICAL.TimezoneService.register(tz);
  }
  cache.set(url, { fetchedAt: Date.now(), root });
  return root;
}

const ms = (t: ICAL.Time) => t.toUnixTime() * 1000;

/** Timed events from every configured calendar overlapping [fromMs, toMs), clipped to that window. */
export async function calendarEvents(fromMs: number, toMs: number, fresh = false): Promise<CalendarEventsResult> {
  const urls = calendarUrls();
  if (!urls.length) return { events: [], error: null };

  const results = await Promise.allSettled(urls.map((url) => loadCalendar(url, fresh)));
  const events: CalendarEvent[] = [];
  let failed = 0;
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') events.push(...eventsIn(r.value, fromMs, toMs));
    else { failed++; console.error(`[googleCalendar] calendar ${i + 1} of ${urls.length} could not be read:`, r.reason); }
  });

  events.sort((a, b) => a.startMs - b.startMs);
  const error = failed === 0 ? null
    : failed === urls.length ? 'Google Calendar could not be read'
    : `${failed} of ${urls.length} Google calendars could not be read`;
  return { events, error };
}

function eventsIn(root: ICAL.Component, fromMs: number, toMs: number): CalendarEvent[] {
  // A moved or edited single occurrence is a separate VEVENT with the same UID and a
  // RECURRENCE-ID; attach those to their series so the series shows the edited version.
  const masters = new Map<string, ICAL.Event>();
  const exceptions: ICAL.Component[] = [];
  for (const comp of root.getAllSubcomponents('vevent')) {
    if (comp.hasProperty('recurrence-id')) exceptions.push(comp);
    else masters.set(String(comp.getFirstPropertyValue('uid')), new ICAL.Event(comp));
  }
  const orphans: ICAL.Event[] = [];
  for (const comp of exceptions) {
    const master = masters.get(String(comp.getFirstPropertyValue('uid')));
    if (master) master.relateException(comp);
    else orphans.push(new ICAL.Event(comp));
  }

  const events: CalendarEvent[] = [];
  const push = (title: string, start: ICAL.Time, end: ICAL.Time) => {
    if (start.isDate) return; // all-day
    const s = ms(start);
    const e = ms(end);
    if (e <= fromMs || s >= toMs) return;
    events.push({ title: title || 'Busy', startMs: Math.max(s, fromMs), endMs: Math.min(e, toMs) });
  };

  for (const event of [...masters.values(), ...orphans]) {
    if (event.component.getFirstPropertyValue('status') === 'CANCELLED') continue;
    if (!event.isRecurring()) {
      push(event.summary, event.startDate, event.endDate);
      continue;
    }
    const it = event.iterator();
    for (let i = 0, next = it.next(); next && i < MAX_OCCURRENCES; i++, next = it.next()) {
      if (ms(next) >= toMs) break;
      const occ = event.getOccurrenceDetails(next);
      if (occ.item.component.getFirstPropertyValue('status') === 'CANCELLED') continue;
      push(occ.item.summary, occ.startDate, occ.endDate);
    }
  }

  return events;
}
