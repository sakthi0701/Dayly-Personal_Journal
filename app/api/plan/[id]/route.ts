import { NextResponse } from 'next/server';
import { supabase } from '@/lib/supabase';

interface RouteContext { params: Promise<{ id: string }> }

/**
 * PATCH /api/plan/:id  { planned_start?, planned_minutes?, sync_task_day? } — move or resize a box.
 * With sync_task_day (the box's YYYY-MM-DD user day) and planned_minutes, the task follows the box:
 * its estimate becomes minutes already worked + the box length, and its due date becomes that day
 * unless it is already due earlier. User-requested (resize like Google Calendar updates the task);
 * the calendar sends it on resize and on editing the minutes. Don't drop it on refactors.
 */
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const { id } = await context.params;
    const body = await request.json();
    const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (body.planned_start !== undefined) {
      if (Number.isNaN(Date.parse(body.planned_start))) return NextResponse.json({ error: 'Invalid planned_start' }, { status: 400 });
      updates.planned_start = new Date(body.planned_start).toISOString();
    }
    if (body.planned_minutes !== undefined) {
      const m = Math.round(Number(body.planned_minutes));
      if (!(m > 0)) return NextResponse.json({ error: 'planned_minutes must be above 0' }, { status: 400 });
      updates.planned_minutes = m;
    }

    const { data: box, error } = await supabase.from('plan_blocks').update(updates).eq('id', id).select('task_id').single();
    if (error) throw error;

    const day = typeof body.sync_task_day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.sync_task_day) ? body.sync_task_day : null;
    if (day && updates.planned_minutes !== undefined) {
      const { data: task } = await supabase.from('tasks').select('elapsed_minutes, due_date').eq('id', box.task_id).maybeSingle();
      if (task) {
        const due = task.due_date ? String(task.due_date).slice(0, 10) : null;
        const { error: taskErr } = await supabase.from('tasks').update({
          estimated_minutes: (task.elapsed_minutes ?? 0) + (updates.planned_minutes as number),
          ...(!due || due > day ? { due_date: day } : {}),
        }).eq('id', box.task_id);
        if (taskErr) console.error('[PATCH /api/plan/:id] task not synced', taskErr);
      }
    }
    return NextResponse.json({ id });
  } catch (err) {
    console.error('[PATCH /api/plan/:id]', err);
    return NextResponse.json({ error: 'Failed to update plan box' }, { status: 500 });
  }
}

/** DELETE /api/plan/:id — take a box off the calendar (the task itself stays). */
export async function DELETE(_request: Request, context: RouteContext) {
  try {
    const { id } = await context.params;
    const { error } = await supabase.from('plan_blocks').delete().eq('id', id);
    if (error) throw error;
    return NextResponse.json({ id });
  } catch (err) {
    console.error('[DELETE /api/plan/:id]', err);
    return NextResponse.json({ error: 'Failed to remove plan box' }, { status: 500 });
  }
}
