/**
 * GET /api/calls/pause → { pausedUntil: string | null, reason: string | null }
 *
 * The laptop's call manager asks this before ringing: a pause set from the chat, Telegram or a call
 * ("gaming till 9:30") lives on the server (lib/callPause.ts), so every device sees it.
 */

import { NextResponse } from 'next/server';
import { getActivePause } from '@/lib/callPause';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const pause = await getActivePause();
    return NextResponse.json({ pausedUntil: pause?.until ?? null, reason: pause?.reason ?? null });
  } catch (err) {
    console.error('[GET /api/calls/pause]', err);
    return NextResponse.json({ error: 'Could not check the pause' }, { status: 500 });
  }
}
