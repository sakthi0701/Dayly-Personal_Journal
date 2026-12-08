/**
 * lib/plan/client.ts — browser side of the Day Plan: fetching the day and the "plan changed" event.
 * (The redesign also booked phone alarms here; that nudge was left out when porting to the old UI.)
 */

import type { DayPlanData } from './day';
import { getUserTimeZone } from '@/lib/utils/userTimeZone';

/** Fired on window after any box is created, moved, resized or removed. */
export const PLAN_CHANGED_EVENT = 'dayly-plan-changed';

export async function fetchDayPlan(): Promise<DayPlanData> {
  const res = await fetch(`/api/plan/day?tz=${encodeURIComponent(getUserTimeZone())}`, { cache: 'no-store' });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? 'Failed to load the day plan');
  return data as DayPlanData;
}

export function notifyPlanChanged(): void {
  window.dispatchEvent(new Event(PLAN_CHANGED_EVENT));
}
