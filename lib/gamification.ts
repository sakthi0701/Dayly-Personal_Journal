import { supabase } from '@/lib/supabase';
import { DEFAULT_TIME_ZONE, addDays, dayOf, dayWindow, daysBetween, normalizeTimeZone, todayStr } from '@/lib/utils/day';

// Use the enum type from DB
export type AvatarState = 'sun' | 'ice' | 'dormant';

export interface UserStats {
    id: string;
    streak_days: number;
    longest_streak: number;
    streak_start_date: string | null;
    total_entries: number;
    coins: number;
    shields: number;
    shield_month: string | null;
    shield_bought: number;
    last_entry_date: string | null;
    user_timezone: string;
    current_avatar_state: AvatarState;
    has_onboarded: boolean;
}

export async function getUserStats(): Promise<UserStats | null> {
    const { data, error } = await supabase
        .from('user_stats')
        .select('*')
        .limit(1)
        .single();

    if (error) {
        if (error.code === 'PGRST116') {
            // No rows found
            return null;
        }
        console.error("Error fetching stats:", error);
        return null;
    }

    const stats = data as UserStats;

    // Show a broken streak as 0 right away, without waiting for the next write.
    if (stats.streak_days > 0 && !streakStatus(stats, normalizeTimeZone(stats.user_timezone)).alive) {
        stats.streak_days = 0;
        stats.current_avatar_state = 'ice';
    }

    return stats;
}

// ── Streak ────────────────────────────────────────────────────────────────────
// User-requested rule: a day keeps the streak when it has at least STREAK_FOCUS_MINUTES of
// focus OR any journal entry (typed, Telegram or voice call). Days are the user's 04:00-based
// days (lib/utils/day.ts). The last credited day is derived from streak_start_date +
// streak_days, so focus and journaling can both credit a day without a new DB column.
// Do not go back to "journal entries only" or to last_entry_date for the streak.

/** Focus minutes in one day that keep the streak alive. */
export const STREAK_FOCUS_MINUTES = 60;

export function streakStatus(
    stats: Pick<UserStats, 'streak_days' | 'streak_start_date'>,
    timezone: string,
    now: Date = new Date(),
): { creditedToday: boolean; alive: boolean } {
    if (!stats.streak_start_date || stats.streak_days <= 0) return { creditedToday: false, alive: false };
    const lastCreditedDay = addDays(dayOf(new Date(stats.streak_start_date), timezone), stats.streak_days - 1);
    const gap = daysBetween(lastCreditedDay, todayStr(timezone, now));
    return { creditedToday: gap <= 0, alive: gap <= 1 };
}

export interface StreakCredit {
    newStreak: number;
    /** This call is what credited today. */
    isNewStreakDay: boolean;
    /** Today extended a streak that was alive yesterday. */
    isContinuedStreak: boolean;
    milestone: number | null;
}

async function getOrCreateStats(): Promise<UserStats | null> {
    const { data } = await supabase.from('user_stats').select('*').limit(1).maybeSingle();
    if (data) return data as UserStats;
    const { data: created, error } = await supabase.from('user_stats').insert([{ user_timezone: DEFAULT_TIME_ZONE }]).select().single();
    if (error || !created) {
        console.error('Failed to init stats', error);
        return null;
    }
    return created as UserStats;
}

/** Count today toward the streak (no-op if today is already counted). */
export async function creditStreakDay(clientTimezone?: string): Promise<StreakCredit | null> {
    const stats = await getOrCreateStats();
    if (!stats) return null;
    const timezone = normalizeTimeZone(clientTimezone ?? stats.user_timezone);
    const { creditedToday, alive } = streakStatus(stats, timezone);
    if (creditedToday) {
        return { newStreak: stats.streak_days, isNewStreakDay: false, isContinuedStreak: false, milestone: null };
    }

    const nowIso = new Date().toISOString();
    const newStreak = alive ? stats.streak_days + 1 : 1;
    const { error } = await supabase
        .from('user_stats')
        .update({
            streak_days: newStreak,
            longest_streak: Math.max(stats.longest_streak ?? 0, newStreak),
            streak_start_date: alive ? stats.streak_start_date : nowIso,
            current_avatar_state: updateAvatarState(newStreak),
            updated_at: nowIso,
        })
        .eq('id', stats.id);
    if (error) console.error('Streak update error:', error);

    return { newStreak, isNewStreakDay: true, isContinuedStreak: alive, milestone: [3, 7, 30].includes(newStreak) ? newStreak : null };
}

/** Credit today once its completed focus time reaches STREAK_FOCUS_MINUTES. Call after a session completes. */
export async function creditStreakForFocus(): Promise<StreakCredit | null> {
    const stats = await getOrCreateStats();
    if (!stats) return null;
    const timezone = normalizeTimeZone(stats.user_timezone);
    const { start, end } = dayWindow(timezone);
    const { data: blocks } = await supabase
        .from('time_blocks')
        .select('duration')
        .eq('completed', true)
        .gte('created_at', start)
        .lt('created_at', end);
    const minutes = (blocks ?? []).reduce((sum, b) => sum + (b.duration ?? 0), 0) / 60;
    return minutes >= STREAK_FOCUS_MINUTES ? creditStreakDay(timezone) : null;
}

/**
 * Calculates the Avatar State based on the streak.
 */
export function updateAvatarState(streakDays: number): AvatarState {
    if (streakDays > 0) return 'sun';
    return 'ice';
}

/**
 * Coins earned for a journal entry: 50 for the first of the day (+50 when it is also what
 * extends the streak), 10 for further entries that day.
 */
export function calculateEntryCoins(isFirstEntryToday: boolean, extendsStreak: boolean): number {
    if (!isFirstEntryToday) return 10;
    return extendsStreak ? 100 : 50;
}

// ── Coins economy ─────────────────────────────────────────────────────────────
// Coins are the only currency: earned from focus, tasks and journaling; lost to
// habit penalties and spent in the shop. XP/levels were removed on purpose (coins
// are enough) — don't reintroduce them. user_stats.xp stays in the DB but is no
// longer written. All changes go through the apply_coin_tx SQL function
// (supabase/coins.sql) so the ledger and balance stay in sync.

export const COIN_RULES = {
  /** Per check-in short of a good habit's weekly goal */
  missPenalty: 40,
  /** Per day a bad habit was logged as failed */
  failPenalty: 40,
  /** Skipped days that reduce a week's goal (more skips are treated as misses) */
  maxExcusedSkips: 1,
  /** Multiplier by consecutive missed weeks for the same habit: 1st, 2nd, 3rd+ */
  missStreakMultiplier: [1, 1.5, 2],
  /** Habit Shield base price; doubles per purchase within a month */
  shieldBasePrice: 150,
} as const;

export interface CoinTxResult {
  ok: boolean;
  duplicate?: boolean;
  insufficient?: boolean;
  shielded?: boolean;
  coins?: number;
  error?: string;
}

export async function applyCoinTx(params: {
  amount: number;
  source: string;
  reason: string;
  refId?: string;
  meta?: Record<string, unknown>;
  requireFunds?: boolean;
  shieldable?: boolean;
}): Promise<CoinTxResult> {
  const { data, error } = await supabase.rpc('apply_coin_tx', {
    p_amount: params.amount,
    p_xp_delta: 0, // XP retired — kept only because the SQL signature requires it
    p_source: params.source,
    p_reason: params.reason,
    p_ref_id: params.refId ?? null,
    p_meta: params.meta ?? {},
    p_require_funds: params.requireFunds ?? false,
    p_shieldable: params.shieldable ?? false,
  });
  if (error) throw error;
  return data as CoinTxResult;
}

/**
 * Award (or correct) coin earnings.
 * Used by Pomodoro completion, task done and journal entries.
 */
export async function earnCoins(amount: number, reason = 'Earned coins'): Promise<void> {
  try {
    await applyCoinTx({ amount, source: 'earn', reason });
  } catch (err) {
    console.error('[earnCoins] failed:', err);
  }
}


export async function updateUserStatsOnEntry(clientTimezone?: string) {
    const stats = await getOrCreateStats();
    if (!stats) return;

    // The zone the client sent, else the saved one. (This used to default to 'UTC' and then
    // SAVE it, so entries saved without a zone moved the streak onto UTC days. Don't restore that default.)
    const timezone = normalizeTimeZone(clientTimezone ?? stats.user_timezone);
    const nowIso = new Date().toISOString();
    const isFirstEntryToday = !stats.last_entry_date || dayOf(new Date(stats.last_entry_date), timezone) !== todayStr(timezone);

    const { error } = await supabase
        .from('user_stats')
        .update({
            total_entries: stats.total_entries + 1,
            last_entry_date: nowIso,
            ...(clientTimezone ? { user_timezone: timezone } : {}),
            updated_at: nowIso,
        })
        .eq('id', stats.id);
    if (error) console.error('Stats update error:', error);

    const credit = await creditStreakDay(timezone);
    const extendsStreak = !!credit?.isNewStreakDay && credit.isContinuedStreak;
    const gainedCoins = calculateEntryCoins(isFirstEntryToday, extendsStreak);
    await earnCoins(gainedCoins, extendsStreak ? 'Journal entry (streak day)' : 'Journal entry');

    return {
        gainedCoins,
        newStreak: credit?.newStreak ?? stats.streak_days,
        isNewStreakDay: credit?.isNewStreakDay ?? false,
        milestone: credit?.milestone ?? null,
    };
}
