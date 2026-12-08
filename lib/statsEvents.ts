/**
 * Tells the sidebar that coins or the streak just changed, so it re-reads them now.
 * The sidebar used to load the balance once per page load, which made coins look a day late.
 * Call notifyStatsChanged() after any client action that earns or spends coins.
 */
export const STATS_CHANGED_EVENT = 'dayly-stats-changed';

export function notifyStatsChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(STATS_CHANGED_EVENT));
}
