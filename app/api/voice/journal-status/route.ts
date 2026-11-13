/**
 * GET /api/voice/journal-status → { writtenInApp: boolean }
 *
 * The laptop asks this at 11 pm: the journal call only rings if today's journal
 * hasn't been started in the app editor yet.
 */

import { NextResponse } from 'next/server';
import { getJournalStatus } from '@/lib/voice/journal';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const { writtenInApp } = await getJournalStatus();
    return NextResponse.json({ writtenInApp });
  } catch (err) {
    console.error('[GET /api/voice/journal-status]', err);
    return NextResponse.json({ error: 'Could not check the journal' }, { status: 500 });
  }
}
