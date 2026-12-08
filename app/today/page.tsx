import DayCalendar from '@/components/plan/DayCalendar';

/** Today: the Day Plan calendar on its own page (ported from the redesign, old UI styling). */
export default function TodayPage() {
  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-200">
      <div className="px-6 pt-6 pb-4 border-b border-zinc-800/60">
        <h1 className="text-2xl font-bold text-white tracking-tight">Today</h1>
        <p className="text-sm text-zinc-500 mt-0.5">Give every task a time. See where the day actually went.</p>
      </div>
      <div className="px-6 py-6 max-w-4xl">
        <DayCalendar tall />
      </div>
    </div>
  );
}
