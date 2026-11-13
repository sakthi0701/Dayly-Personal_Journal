'use client';

/**
 * /chat — text Jarvis inside the app.
 *
 * Shows the ONE shared conversation (Telegram texts, scheduled check-ins, voice-call recaps and
 * messages sent here) from /api/chat, and polls so messages from other channels appear.
 */

import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Brain, Loader2, Phone, Send } from 'lucide-react';
import { CALL_NOW_EVENT } from '@/lib/voice/settings';

interface ChatMessage { id: string; role: 'user' | 'assistant'; content: string; created_at: string }

const POLL_MS = 20_000;
/** Matches both "[Voice check-in call…" and "[Voice journal call…" recaps (api/voice/save) */
const CALL_RECAP_PREFIX = '[Voice ';

function timeLabel(iso: string) {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return d.toLocaleString(undefined, sameDay
    ? { hour: 'numeric', minute: '2-digit' }
    : { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

/** Telegram-style formatting the agent writes: *bold*, _italic_, "- " bullets, line breaks. */
function FormattedText({ text }: { text: string }) {
  return (
    <>
      {text.split('\n').map((line, i) => {
        const bullet = /^\s*[-•]\s+/.test(line);
        const body = bullet ? line.replace(/^\s*[-•]\s+/, '') : line;
        const parts = body.split(/(\*[^*\n]+\*|_[^_\n]+_)/g).map((p, j) => {
          if (/^\*[^*]+\*$/.test(p)) return <strong key={j} className="text-white font-semibold">{p.slice(1, -1)}</strong>;
          if (/^_[^_]+_$/.test(p)) return <em key={j}>{p.slice(1, -1)}</em>;
          return <Fragment key={j}>{p}</Fragment>;
        });
        if (!line.trim()) return <div key={i} className="h-2" />;
        return bullet
          ? <div key={i} className="flex gap-2 pl-1"><span className="text-zinc-500">•</span><span>{parts}</span></div>
          : <div key={i}>{parts}</div>;
      })}
    </>
  );
}

export default function ChatPage() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const sendingRef = useRef(false);

  const load = useCallback(async () => {
    if (sendingRef.current) return; // don't overwrite the optimistic message mid-send
    try {
      const res = await fetch(`/api/chat?t=${Date.now()}`);
      const data = await res.json();
      if (res.ok) setMessages(data.messages ?? []);
    } catch { /* offline — keep what we have */ }
    setLoaded(true);
  }, []);

  useEffect(() => {
    void load();
    const id = setInterval(load, POLL_MS);
    const onFocus = () => void load();
    window.addEventListener('focus', onFocus);
    return () => { clearInterval(id); window.removeEventListener('focus', onFocus); };
  }, [load]);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages, sending]);

  const send = async () => {
    const text = input.trim();
    if (!text || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setError(null);
    setInput('');
    setMessages((prev) => [...prev, { id: `local-${Date.now()}`, role: 'user', content: text, created_at: new Date().toISOString() }]);
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: text }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'Jarvis could not reply. Try again.');
      setInput(text); // give the message back so it isn't lost
    } finally {
      sendingRef.current = false;
      setSending(false);
      void load(); // the server copy has both turns in order
    }
  };

  return (
    <div className="h-[100dvh] flex flex-col bg-zinc-950 text-zinc-200">
      <header className="flex items-center gap-3 px-5 py-4 border-b border-zinc-800/80">
        <Brain className="w-5 h-5 text-violet-400" />
        <div className="min-w-0">
          <h1 className="text-base font-semibold text-white">Jarvis</h1>
          <p className="text-[11px] text-zinc-500 truncate">Same conversation as Telegram and your check-in calls</p>
        </div>
        <button
          onClick={() => window.dispatchEvent(new Event(CALL_NOW_EVENT))}
          className="ml-auto flex items-center gap-1.5 px-3 py-1.5 bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-300 text-xs rounded-lg transition-colors"
        >
          <Phone className="w-3.5 h-3.5" /> Call me
        </button>
      </header>

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl mx-auto px-4 py-5 space-y-3">
          {!loaded && (
            <div className="flex justify-center py-10"><Loader2 className="w-5 h-5 animate-spin text-zinc-600" /></div>
          )}
          {loaded && messages.length === 0 && (
            <p className="text-center text-sm text-zinc-600 py-10">
              Nothing from the last while. Tell Jarvis what you&apos;re up to — a task update, a break, or an idea to think through.
            </p>
          )}

          {messages.map((m) => {
            if (m.role === 'assistant' && m.content.startsWith(CALL_RECAP_PREFIX)) {
              const [header, ...rest] = m.content.split('\n');
              return (
                <details key={m.id} className="mx-auto max-w-[92%] bg-zinc-900/60 border border-zinc-800 rounded-xl px-4 py-2 text-xs text-zinc-400">
                  <summary className="cursor-pointer flex items-center gap-2 list-none">
                    <Phone className="w-3.5 h-3.5 text-cyan-400" />
                    {header.replace(/^\[|\]$/g, '')} · {timeLabel(m.created_at)}
                  </summary>
                  <div className="mt-2 space-y-0.5 whitespace-pre-wrap">{rest.join('\n')}</div>
                </details>
              );
            }
            const mine = m.role === 'user';
            return (
              <div key={m.id} className={`flex flex-col ${mine ? 'items-end' : 'items-start'}`}>
                <div className={`max-w-[85%] px-4 py-2.5 rounded-2xl text-sm leading-relaxed break-words ${
                  mine ? 'bg-indigo-600/30 border border-indigo-500/30' : 'bg-zinc-900 border border-zinc-800 text-zinc-300'
                }`}>
                  <FormattedText text={m.content} />
                </div>
                <span className="mt-1 px-1 text-[10px] text-zinc-600">{timeLabel(m.created_at)}</span>
              </div>
            );
          })}

          {sending && (
            <div className="flex">
              <div className="px-4 py-3 bg-zinc-900 border border-zinc-800 rounded-2xl flex items-center gap-2 text-xs text-zinc-500">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-violet-400" /> Jarvis is typing…
              </div>
            </div>
          )}
          <div ref={endRef} />
        </div>
      </div>

      <div className="border-t border-zinc-800/80 px-4 py-3">
        {error && <p className="max-w-3xl mx-auto mb-2 text-xs text-rose-400">{error}</p>}
        <form onSubmit={(e) => { e.preventDefault(); void send(); }} className="max-w-3xl mx-auto relative">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }}
            placeholder="Message Jarvis…"
            rows={2}
            className="w-full bg-zinc-900 border border-zinc-800 rounded-xl py-2.5 pl-4 pr-11 text-sm text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-600 resize-none"
          />
          <button
            type="submit"
            disabled={sending || !input.trim()}
            aria-label="Send"
            className="absolute right-2 bottom-3 p-1.5 text-zinc-400 hover:text-white disabled:opacity-30 rounded-lg hover:bg-zinc-800 transition-colors"
          >
            <Send className="w-4 h-4" />
          </button>
        </form>
      </div>
    </div>
  );
}
