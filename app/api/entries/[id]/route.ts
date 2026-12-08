import { NextResponse } from 'next/server';
import { supabase } from '@/lib/supabase';
import { mem0 } from '@/lib/ai/memory';
import { generateEmbedding } from '@/lib/embeddings';
import { stripHtml } from '@/lib/utils/text';

export async function GET(
    request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const { id } = await params;

        const { data: entry, error } = await supabase
            .from('entries')
            .select('*')
            .eq('id', id)
            .single();

        if (error || !entry) {
            return NextResponse.json({ error: 'Entry not found' }, { status: 404 });
        }

        return NextResponse.json({ entry });
    } catch (error) {
        console.error('Error fetching entry:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}

export async function PATCH(
    request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    try {
        const { id } = await params;
        const body = await request.json();
        const { content, mood, image_url } = body;

        if (!content) {
            return NextResponse.json({ error: 'Content is required' }, { status: 400 });
        }

        console.log(`Updating entry ${id}...`);

        // 0. Verify existence
        const { data: existing, error: fetchErr } = await supabase
            .from('entries')
            .select('id, created_at')
            .eq('id', id)
            .single();

        if (fetchErr || !existing) {
            return NextResponse.json({ error: 'Entry not found' }, { status: 404 });
        }

        // 1. Update the Supabase entries table (content + metadata, embedding updated below)
        const { error: updateError } = await supabase
            .from('entries')
            // Only touch mood when a caller sends it. The app editor no longer does (mood picker removed
            // on purpose), and old entries must keep their mood; don't turn this back into `mood: undefined`/null.
            .update({ content, image_url, ...(mood !== undefined ? { mood } : {}) })
            .eq('id', id);

        if (updateError) {
            console.error('Supabase update error:', updateError);
            return NextResponse.json({ error: 'Failed to update entry metadata' }, { status: 500 });
        }

        // 2, 3 & 4. Vector + Memory Operations (Awaited to prevent premature serverless termination on Vercel)
        const plainText = stripHtml(content);

        if (plainText) {
            // 2a. Regenerate and save embedding directly to the entries table
            try {
                const embedding = await generateEmbedding(plainText);
                const { error: embeddingError } = await supabase
                    .from('entries')
                    .update({ embedding })
                    .eq('id', id);

                if (embeddingError) {
                    console.error('Failed to update embedding on entries table:', embeddingError);
                } else {
                    console.log(`Embedding updated for entry ${id}.`);
                }
            } catch (e) {
                console.error('Embedding generation failed:', e);
            }

            // 2b. Delete old mem0 memory chunks for this entry
            let memoryDeleted = false;
            try {
                const { error: deleteError } = await supabase
                    .from('memories')
                    .delete()
                    .contains('metadata', { entry_id: id });

                if (deleteError) {
                    console.error('Background memory deletion failed:', deleteError);
                } else {
                    memoryDeleted = true;
                }
            } catch (e) {
                console.error('Background memory deletion exception:', e);
            }

            // 3. Re-add clean plain text to mem0
            if (memoryDeleted) {
                try {
                    await mem0.add(plainText, { userId: 'default_user', metadata: { entry_id: id } });
                    console.log(`Memory updated for entry ${id}.`);

                    // 4. Align memory and history created_at timestamps with the original entry's created_at
                    if (existing.created_at) {
                        const { data: mems, error: fetchMemsErr } = await supabase
                            .from('memories')
                            .select('id, metadata')
                            .contains('metadata', { entry_id: id });

                        if (!fetchMemsErr && mems && mems.length > 0) {
                            for (const mem of mems) {
                                const updatedMetadata = {
                                    ...(mem.metadata as Record<string, any>),
                                    createdAt: existing.created_at
                                };
                                await supabase
                                    .from('memories')
                                    .update({
                                        metadata: updatedMetadata,
                                        created_at: existing.created_at,
                                        updated_at: existing.created_at
                                    })
                                    .eq('id', mem.id);
                            }

                            const memoryIds = mems.map(m => m.id);
                            await supabase
                                .from('history')
                                .update({
                                    created_at: existing.created_at,
                                    updated_at: existing.created_at
                                })
                                .in('memory_id', memoryIds);

                            console.log(`Aligned memory & history timestamps with entry created_at: ${existing.created_at}`);
                        }
                    }
                } catch (e) {
                    console.error('Background memory update exception:', e);
                }
            }
        } else {
            console.warn(`Entry ${id} has no plain text after stripping HTML. Skipping vector update.`);
        }

        return NextResponse.json({ success: true });
    } catch (error) {
        console.error('Processing error:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}
