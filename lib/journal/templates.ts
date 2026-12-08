/**
 * lib/journal/templates.ts
 *
 * Fill-in journal templates shown above the entry editor (they replaced the mood picker).
 * Content only: the picker UI reads this list, so wording can change here without touching the UI.
 *
 * Each section is inserted as a heading (the label) followed by an empty paragraph. The hint is shown
 * as placeholder text in that empty paragraph and is never saved (see EntryEditor's Placeholder config).
 */

export interface TemplateSection {
    /** Saved into the entry as a heading. Ends with ":" so stripped text reads "Label:\nanswer". */
    label: string;
    /** Guiding question shown as placeholder text in the empty answer paragraph. Never saved. */
    hint: string;
}

export interface JournalTemplate {
    id: string;
    name: string;
    description: string;
    sections: TemplateSection[];
}

export const JOURNAL_TEMPLATES: JournalTemplate[] = [
    {
        id: 'daily-review',
        name: 'Daily review',
        description: 'Plan against reality, and what tomorrow looks like.',
        sections: [
            { label: 'What I planned:', hint: 'What did you say you would get done today? List it.' },
            { label: 'What I actually did:', hint: 'What actually got finished. Count it, do not round up.' },
            { label: 'Why the gap:', hint: 'Where did the time go? The real reason, not the comfortable one.' },
            // Keep this label exactly "Plan for tomorrow:". The end-of-day voice call reads yesterday's
            // entry looking for that line (lib/voice/prompt.ts, lib/voice/journal.ts). Do not reword it.
            { label: 'Plan for tomorrow:', hint: 'One to three concrete things, most important first, separated by semicolons.' },
        ],
    },
    {
        id: 'thought-record',
        name: 'Thought record',
        description: 'Take apart a thought that is dragging you down.',
        sections: [
            { label: 'Situation:', hint: 'Where, when, what happened. Facts only.' },
            { label: 'Automatic thought:', hint: 'The first thing your head said. Write it word for word.' },
            { label: 'Feeling and how strong (0-100):', hint: 'Name the feeling and rate it, e.g. anxious 70.' },
            { label: 'Evidence for:', hint: 'Facts that back the thought up. Feelings do not count.' },
            { label: 'Evidence against:', hint: 'Facts that do not fit the thought. What is it ignoring?' },
            { label: 'Balanced view:', hint: 'A version that fits all the evidence. Rate the feeling again.' },
            { label: 'What I will do:', hint: 'One action, and when you will do it.' },
        ],
    },
    {
        id: 'slip-analysis',
        name: 'Slip analysis',
        description: 'For a wasted session or day: what broke and the rule that stops it.',
        sections: [
            { label: 'What I was supposed to do:', hint: 'The task, and when it was meant to happen.' },
            { label: 'Trigger:', hint: 'The exact moment it turned. What were you doing, feeling, looking at?' },
            { label: 'What I did instead:', hint: 'Be specific. Which app or activity, and for how long.' },
            { label: 'What it cost:', hint: 'Hours lost, and what that pushes back.' },
            { label: 'The rule I am setting:', hint: 'If this happens, then I do that. One rule you will actually keep.' },
        ],
    },
    {
        id: 'weekly-review',
        name: 'Weekly review',
        description: 'The week in numbers, and one priority for the next.',
        sections: [
            { label: 'Wins:', hint: 'What moved forward this week. Evidence, not vibes.' },
            { label: 'Misses:', hint: 'What you said you would do and did not.' },
            { label: 'Habits kept and broken:', hint: 'Which held, which slipped, and on which days.' },
            { label: 'Stop, start, continue:', hint: 'One thing to stop, one to start, one to keep doing.' },
            { label: 'The one thing for next week:', hint: 'If only one thing gets done next week, what is it?' },
        ],
    },
];

/** Label -> hint, so the editor can show the right hint under each template heading. */
const HINT_BY_LABEL = new Map(
    JOURNAL_TEMPLATES.flatMap((t) => t.sections.map((s) => [s.label, s.hint] as const)),
);

/** The hint for a template heading, or undefined if the heading is not a (still unedited) template label. */
export function hintForLabel(label: string): string | undefined {
    return HINT_BY_LABEL.get(label.trim());
}
