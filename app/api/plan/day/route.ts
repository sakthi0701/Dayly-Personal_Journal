import { NextResponse } from 'next/server';
import { loadDayPlan } from '@/lib/plan/day';
import { clock } from '@/lib/plan/shared';
import { normalizeTimeZone } from '@/lib/utils/day';

export const dynamic = 'force-dynamic';

/**
 * GET /api/plan/day?tz=<IANA zone>[&debug=1][&refresh=1]
 *
 * One user day (04:00-based) for the Day Plan calendar: plan boxes with their status, real
 * sittings, breaks, the unscheduled tray and unaccounted time (lib/plan/day.ts).
 * debug=1 adds a readable list: why each box has its status and where every gap is.
 * refresh=1 re-reads Google Calendar instead of using the 10-minute cache (the refresh button).
 */
export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const timeZone = normalizeTimeZone(params.get('tz'));
    const plan = await loadDayPlan(timeZone, new Date(), undefined, params.get('refresh') === '1');

    if (params.get('debug') !== '1') return NextResponse.json(plan);

    const t = (ms: number) => clock(ms, timeZone);
    const sittingByKey = new Map(plan.sittings.map((s) => [s.key, s]));
    return NextResponse.json({
      ...plan,
      debug: {
        boxes: plan.boxes.map((b) => {
          const s = b.sittingKey ? sittingByKey.get(b.sittingKey) : null;
          return `${t(b.startMs)} ${b.title} (${b.minutes} min): ${b.status}` +
            (s ? `, claimed sitting ${t(s.startMs)}–${t(s.endMs)} (${s.sessionIds.length} session(s)), late ${b.lateMinutes} min` : '');
        }),
        sittings: plan.sittings.map((s) => `${t(s.startMs)}–${t(s.endMs)} ${s.title}${s.running ? ' (running)' : ''}${s.boxId ? '' : ' [unplanned]'}`),
        breaks: plan.breaks.map((b) => `${t(b.startMs)}–${t(b.endMs)}`),
        events: plan.eventsError ? [plan.eventsError] : plan.events.map((e) => `${t(e.startMs)}–${t(e.endMs)} ${e.title}`),
        gaps: plan.unaccounted.gaps.map((g) => `${t(g.startMs)}–${t(g.endMs)} (${Math.round((g.endMs - g.startMs) / 60_000)} min)`),
      },
    });
  } catch (err) {
    console.error('[GET /api/plan/day]', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Failed to load the day plan' }, { status: 500 });
  }
}
