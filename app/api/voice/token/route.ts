/**
 * POST /api/voice/token
 *
 * Mints a single-use Gemini Live ephemeral token for a Jarvis check-in call.
 * The whole session config (persona, live data, tools, voice) is LOCKED into the token,
 * so the phone never sees GEMINI_API_KEY and can't repurpose the token for anything else.
 */

import { NextResponse } from 'next/server';
import { EndSensitivity, GoogleGenAI, Modality } from '@google/genai';
import { buildAccountabilityContext } from '@/lib/telegram-agent/checkin';
import { loadHistory } from '@/lib/telegram-agent/pipeline';
import { buildCallInstruction, buildCallTools, buildJournalCallInstruction } from '@/lib/voice/prompt';
import { getJournalStatus } from '@/lib/voice/journal';
import { getRecentlyEndedPause } from '@/lib/callPause';
import {
  END_OF_SPEECH_SILENCE_MS, LIVE_API_VERSION, LIVE_MODEL, LIVE_VOICE, MAX_CALL_MS, type CallKind,
} from '@/lib/voice/constants';

export async function POST(request: Request) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return NextResponse.json({ error: 'GEMINI_API_KEY is not configured' }, { status: 500 });
  }
  // Body { kind?: 'checkin' | 'journal' } — no body (old clients) means a check-in
  const { kind } = await request.json().catch(() => ({}));
  const callKind: CallKind = kind === 'journal' ? 'journal' : 'checkin';

  try {
    const [context, history, journal, endedPause] = await Promise.all([
      buildAccountabilityContext(),
      loadHistory(6),
      callKind === 'journal' ? getJournalStatus() : null,
      // A pause that just ended makes this the "welcome back" call; lookup failure → a normal check-in
      callKind === 'checkin' ? getRecentlyEndedPause().catch(() => null) : null,
    ]);
    const systemInstruction = journal
      ? buildJournalCallInstruction(context.text, journal)
      : buildCallInstruction(context.text, history, endedPause?.reason);

    const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: LIVE_API_VERSION } });
    const now = Date.now();
    const token = await ai.authTokens.create({
      config: {
        uses: 1,                                                          // one call per token
        newSessionExpireTime: new Date(now + 60_000).toISOString(),       // must connect within 60s
        expireTime: new Date(now + MAX_CALL_MS + 60_000).toISOString(),   // hard stop for the session
        // NOTE: don't add `lockAdditionalFields: []` — the API rejects it ("field_mask is invalid").
        // Setting liveConnectConstraints already locks every field set below.
        liveConnectConstraints: {
          model: LIVE_MODEL,
          config: {
            responseModalities: [Modality.AUDIO],
            systemInstruction,
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: LIVE_VOICE } } },
            inputAudioTranscription: {},   // subtitles for what the user says
            outputAudioTranscription: {},  // subtitles for what Jarvis says
            // Patience: wait longer before treating a pause as "done talking" (see constant)
            realtimeInputConfig: {
              automaticActivityDetection: {
                endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
                silenceDurationMs: END_OF_SPEECH_SILENCE_MS,
              },
            },
            tools: [{ functionDeclarations: buildCallTools() }],
          },
        },
      },
    });

    if (!token.name) throw new Error('Token response had no name');
    return NextResponse.json({ token: token.name, focusInProgress: context.focusInProgress });
  } catch (err) {
    console.error('[Voice] Token mint failed:', err);
    return NextResponse.json({ error: 'Could not start the call' }, { status: 500 });
  }
}
