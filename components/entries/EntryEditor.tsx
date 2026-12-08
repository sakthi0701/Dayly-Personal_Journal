'use client'

import { useState, useEffect, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { ArrowLeft, Save, Loader2, Waves, Sparkles } from 'lucide-react'
import Link from 'next/link'

import { useEditor, EditorContent } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import CharacterCount from '@tiptap/extension-character-count'
import Placeholder from '@tiptap/extension-placeholder'
import { AiQuestionNode } from '@/app/entries/new/AiQuestionNode'

import VoiceRecorder from '@/components/voice/VoiceRecorder'
import TemplatePicker from '@/components/entries/TemplatePicker'
import { hintForLabel, type JournalTemplate } from '@/lib/journal/templates'

const MAIN_PLACEHOLDER = "What's on your mind today? (Type or Record)"

// Mood is no longer asked for or saved (owner's request: templates replaced the mood picker).
// The `mood` column and old entries' moods are left untouched; edits simply don't send it.
import ImageUploader from '@/components/entries/ImageUploader'

interface EntryEditorProps {
    initialContent?: string;
    initialImageUrl?: string | null;
    entryId?: string; // If provided, it's an edit
    onSaveAction: (content: string, imageUrl: string | null) => Promise<void>;
    hasOnboardedProp?: boolean;
}

export default function EntryEditor({
    initialContent = '',
    initialImageUrl = null,
    entryId,
    onSaveAction,
    hasOnboardedProp = true
}: EntryEditorProps) {
    const router = useRouter()
    const [content, setContent] = useState(initialContent)
    const [imageUrl, setImageUrl] = useState<string | null>(initialImageUrl)
    const [isSaving, setIsSaving] = useState(false)
    const [isGoingDeeper, setIsGoingDeeper] = useState(false)
    const [showSuccess, setShowSuccess] = useState(false)
    const [hasOnboarded, setHasOnboarded] = useState<boolean>(hasOnboardedProp)
    const [editorReady, setEditorReady] = useState(false)

    // ── Local draft autosave ──────────────────────────────────────────────────
    // Drafts are kept in localStorage, NOT autosaved to the server: a server save creates/updates
    // the entry, which triggers mem0 ingestion + coin/streak rewards on every pause in typing.
    const draftKey = `dayly_entry_draft_${entryId ?? 'new'}`
    const [draftChecked, setDraftChecked] = useState(false)
    const [restoredAt, setRestoredAt] = useState<number | null>(null)
    const [uploaderKey, setUploaderKey] = useState(0) // remounts ImageUploader when a draft swaps its image
    const savedRef = useRef(false)
    const hasFocusedRef = useRef(false) // has the user placed a cursor yet? decides where templates go

    // Sync state if prop changes
    useEffect(() => {
        setHasOnboarded(hasOnboardedProp);
    }, [hasOnboardedProp]);

    const editor = useEditor({
        immediatelyRender: false,
        extensions: [
            StarterKit,
            AiQuestionNode,
            Placeholder.configure({
                // Template hints are real placeholders: a decoration on the empty paragraph under a
                // template heading, so they are never part of the document and never get saved.
                // Don't switch them to typed-in italic text; that text would be saved as if written.
                showOnlyCurrent: false,
                placeholder: ({ editor, node, pos }) => {
                    if (editor.isEmpty) return MAIN_PLACEHOLDER
                    if (node.type.name !== 'paragraph') return ''
                    const $pos = editor.state.doc.resolve(pos)
                    const index = $pos.index()
                    const prev = index > 0 ? $pos.parent.child(index - 1) : null
                    return prev?.type.name === 'heading' ? hintForLabel(prev.textContent) ?? '' : ''
                },
            }),
            CharacterCount,
        ],
        content: initialContent,
        onCreate: () => {
            setEditorReady(true);
        },
        onFocus: () => {
            hasFocusedRef.current = true;
        },
        onUpdate: ({ editor }) => {
            setContent(editor.getHTML());
        },
        editorProps: {
            attributes: {
                class: 'prose prose-invert prose-p:text-xl prose-p:leading-relaxed prose-p:text-zinc-300 font-serif max-w-none focus:outline-none min-h-[50vh] pb-32',
            },
        },
    });

    // Handle onboarding message injection only for new entries
    useEffect(() => {
        async function checkOnboarding() {
            // Only fetch if we aren't absolutely sure they're onboarded
            // or if we are a completely new, blank entry.
            try {
                const res = await fetch('/api/stats/user')
                if (res.ok) {
                    const data = await res.json()
                    const onboarded = data.stats?.has_onboarded ?? true;
                    setHasOnboarded(onboarded)

                    // If not onboarded and editor is ready, inject the greeting
                    if (!onboarded && editor && !initialContent && !entryId) {
                        editor.chain().focus().insertContent([
                            {
                                type: 'aiQuestion',
                                content: [{ type: 'text', text: "Hello Sakthi. I am your Gardener. I'm an AI companion built into this space. My job is to remember the things you forget, organize your thoughts, and help you reflect when you need it most. Don't overthink it—tell me one thing that is on your mind right now." }],
                            },
                            {
                                type: 'paragraph',
                            }
                        ]).run();
                        setContent(editor.getHTML());
                    }
                }
            } catch (e) {
                console.error("Failed to fetch stats", e)
            }
        }

        // Only run this elaborate check if we suspect it's a first-time use
        // (meaning it's a new entry, and we haven't confirmed they are onboarded)
        if (editorReady && !entryId && !hasOnboarded) {
            checkOnboarding()
        }
    }, [editorReady, editor, entryId, initialContent, hasOnboarded]);

    // Empty tiptap docs serialize as "<p></p>", so compare against the editor's emptiness too.
    const isDirty = !showSuccess && (
        (content !== initialContent && !(editor?.isEmpty && !initialContent)) ||
        imageUrl !== initialImageUrl
    )

    // Restore an unsaved draft once the editor exists
    useEffect(() => {
        if (!editorReady || !editor || draftChecked) return
        try {
            const raw = localStorage.getItem(draftKey)
            // Older drafts may still carry a `mood` field; it is ignored now.
            const d = raw ? JSON.parse(raw) as { content?: string; imageUrl?: string | null; savedAt?: number } : null
            if (d && (d.content !== initialContent || d.imageUrl !== initialImageUrl)) {
                if (d.content) { editor.commands.setContent(d.content); setContent(d.content) }
                if (d.imageUrl !== undefined) { setImageUrl(d.imageUrl); setUploaderKey(k => k + 1) }
                setRestoredAt(d.savedAt ?? Date.now())
            }
        } catch { /* corrupt or blocked storage: start clean */ }
        setDraftChecked(true)
    }, [editorReady, editor, draftChecked, draftKey, initialContent, initialImageUrl])

    // Autosave (debounced). Only after the restore check, or the empty first render would wipe the draft.
    useEffect(() => {
        if (!draftChecked || savedRef.current) return
        const id = setTimeout(() => {
            try {
                if (isDirty) localStorage.setItem(draftKey, JSON.stringify({ content, imageUrl, savedAt: Date.now() }))
                else localStorage.removeItem(draftKey)
            } catch { /* storage full/blocked: the leave prompt still protects the text */ }
        }, 800)
        return () => clearTimeout(id)
    }, [content, imageUrl, isDirty, draftChecked, draftKey])

    // Warn on tab close / refresh with unsaved changes
    useEffect(() => {
        if (!isDirty) return
        const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
        window.addEventListener('beforeunload', onBeforeUnload)
        return () => window.removeEventListener('beforeunload', onBeforeUnload)
    }, [isDirty])

    const discardDraft = () => {
        try { localStorage.removeItem(draftKey) } catch { /* ignore */ }
        editor?.commands.setContent(initialContent)
        setContent(initialContent)
        setImageUrl(initialImageUrl)
        setUploaderKey(k => k + 1)
        setRestoredAt(null)
    }

    const handleBack = (e: React.MouseEvent) => {
        if (isDirty && !window.confirm('You have unsaved changes. Leave anyway?\n\nYour draft stays on this device and will be restored when you come back.')) {
            e.preventDefault()
        }
    }

    const handleTranscription = (text: string) => {
        if (!editor) return;
        editor.chain().focus().insertContent(`<p>${text}</p>`).run();
    };

    // Insert a template below the block the cursor is in (or at the end if the user hasn't
    // clicked into the editor yet). Never replaces existing text: only an empty paragraph at
    // that spot is swapped out, so a template on a half-written entry keeps everything above it.
    const insertTemplate = (template: JournalTemplate) => {
        if (!editor) return;
        const { doc, selection } = editor.state;
        const index = hasFocusedRef.current ? selection.$from.index(0) : doc.childCount - 1;
        let start = 0;
        for (let i = 0; i < index; i++) start += doc.child(i).nodeSize;
        const block = doc.child(index);
        const end = start + block.nodeSize;
        const replaceEmpty = block.type.name === 'paragraph' && block.content.size === 0;
        const from = replaceEmpty ? start : end;

        const nodes = template.sections.flatMap((s) => [
            { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: s.label }] },
            { type: 'paragraph' },
        ]);
        // Cursor goes inside the first answer paragraph: past the heading (text + 2 tokens), +1 to enter.
        const firstAnswer = from + template.sections[0].label.length + 2 + 1;
        editor.chain()
            .focus()
            .insertContentAt({ from, to: replaceEmpty ? end : from }, nodes)
            .setTextSelection(firstAnswer)
            .scrollIntoView()
            .run();
    };

    const handleGoDeeper = async () => {
        const plainText = editor?.getText() || '';
        setIsGoingDeeper(true);
        try {
            const res = await fetch('/api/go-deeper', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ content: plainText })
            });
            const data = await res.json();

            if (data.question) {
                editor?.chain().focus().insertContent([
                    {
                        type: 'aiQuestion',
                        content: [{ type: 'text', text: data.question }],
                    },
                    {
                        type: 'paragraph',
                    }
                ]).run();
            } else {
                alert("Could not generate a question.");
            }
        } catch (error) {
            console.error('Error going deeper:', error);
            alert('Failed to connect to the guide.');
        } finally {
            setIsGoingDeeper(false);
        }
    };

    const handleSave = async () => {
        if (!content.trim()) return

        setIsSaving(true)

        try {
            await onSaveAction(content, imageUrl);

            savedRef.current = true
            try { localStorage.removeItem(draftKey) } catch { /* ignore */ }
            setShowSuccess(true)
            setTimeout(() => {
                router.push('/entries')
                router.refresh()
            }, 1000)
        } catch (error) {
            console.error('Error saving entry:', error)
            alert('Failed to save entry. Please try again.')
        } finally {
            setIsSaving(false)
        }
    }

    return (
        <div className="min-h-screen bg-zinc-950 text-zinc-100 p-6 flex flex-col items-center">
            <div className="w-full max-w-2xl">
                <header className="flex items-center justify-between mb-8">
                    <Link href="/entries" onClick={handleBack} className="text-zinc-400 hover:text-white transition-colors">
                        <ArrowLeft className="w-6 h-6" />
                    </Link>
                    <div className="flex items-center gap-2">
                        <button
                            onClick={handleSave}
                            disabled={isSaving || showSuccess || isGoingDeeper || !content.trim()}
                            className={`flex items-center gap-2 px-4 py-2 rounded-full font-medium transition-colors ${showSuccess ? 'bg-green-500 text-white' : 'bg-white text-black hover:bg-zinc-200'} disabled:opacity-50 disabled:cursor-not-allowed`}
                        >
                            {isSaving ? (
                                <>
                                    <Loader2 className="w-4 h-4 animate-spin" />
                                    Saving...
                                </>
                            ) : showSuccess ? (
                                <>
                                    <Save className="w-4 h-4" />
                                    Saved!
                                </>
                            ) : (
                                <>
                                    <Save className="w-4 h-4" />
                                    {entryId ? 'Update Memory' : 'Save Memory'}
                                </>
                            )}
                        </button>
                    </div>
                </header>

                {restoredAt && (
                    <div className="mb-4 flex items-center justify-between gap-3 px-4 py-2.5 rounded-xl border border-amber-500/25 bg-amber-500/10 text-sm text-amber-200">
                        <span>Restored your unsaved draft from {new Date(restoredAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.</span>
                        <button onClick={discardDraft} className="text-xs font-medium text-amber-300 hover:text-white underline underline-offset-2">
                            Discard draft
                        </button>
                    </div>
                )}

                <TemplatePicker onPick={insertTemplate} disabled={!editorReady} />

                <div className="w-full mt-4">
                    <EditorContent editor={editor} />
                </div>
            </div>

            {/* Floating Action Dock */}
            <div className="fixed bottom-8 left-1/2 -translate-x-1/2 z-50">
                <div className="bg-zinc-900/90 backdrop-blur-md border border-zinc-800 rounded-full shadow-2xl flex items-center gap-2 p-2">
                    <ImageUploader
                        key={uploaderKey}
                        onUploadComplete={setImageUrl}
                        initialImage={imageUrl}
                        onRemove={() => setImageUrl(null)}
                    />

                    <VoiceRecorder onTranscription={handleTranscription} />

                    <button
                        onClick={handleGoDeeper}
                        disabled={isGoingDeeper}
                        className="flex items-center gap-2 bg-indigo-600/20 text-indigo-400 hover:bg-indigo-600/30 hover:text-indigo-300 disabled:opacity-50 disabled:cursor-not-allowed transition-all rounded-full px-4 h-12 font-medium ml-1"
                        title="Analyze my draft and ask a deep follow-up question"
                    >
                        {isGoingDeeper ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                            <Waves className="w-4 h-4" />
                        )}
                        <span className="hidden sm:inline">Go Deeper</span>
                    </button>
                </div>
            </div>
        </div>
    )
}
