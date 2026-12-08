'use client';

import { JOURNAL_TEMPLATES, type JournalTemplate } from '@/lib/journal/templates';

// Replaced the mood emoji row at the owner's request: mood picking was not useful, guided
// fill-in templates are what the owner wants. Don't bring MoodSelector back here.
// Styled like the old MoodSelector row (zinc card, rounded chips) to match the old UI.
export default function TemplatePicker({
    onPick,
    disabled = false,
}: {
    onPick: (template: JournalTemplate) => void;
    disabled?: boolean;
}) {
    return (
        <div className="flex flex-wrap items-center gap-2 mb-4 p-4 bg-zinc-900/50 border border-zinc-800 rounded-xl" role="group" aria-label="Journal templates">
            <span className="text-zinc-500 text-sm font-medium mr-2">Template:</span>
            {JOURNAL_TEMPLATES.map((t) => (
                <button
                    key={t.id}
                    type="button"
                    onClick={() => onPick(t)}
                    disabled={disabled}
                    title={t.description}
                    className="px-3 py-1.5 text-sm font-medium rounded-lg border border-zinc-700 text-zinc-300 hover:bg-zinc-800 hover:text-white hover:border-indigo-500/60 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                    {t.name}
                </button>
            ))}
        </div>
    );
}
