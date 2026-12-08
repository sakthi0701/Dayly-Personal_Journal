import { NextResponse } from 'next/server';
import { supabase } from '@/lib/supabase';
import { remainingMinutes } from '@/lib/plan/day';

/**
 * POST /api/plan  { task_id, planned_start (ISO), planned_minutes? }
 * Puts a task on the day calendar. Size defaults to what is left of the task's estimate.
 * Only leaf tasks get boxes (a parent with subtasks is planned through its subtasks), so
 * the same time is never counted twice.
 */
export async function POST(request: Request) {
  try {
    const { task_id, planned_start, planned_minutes } = await request.json();
    if (!task_id || !planned_start || Number.isNaN(Date.parse(planned_start))) {
      return NextResponse.json({ error: 'task_id and a valid planned_start are required' }, { status: 400 });
    }

    const [{ data: task, error: taskErr }, { data: children }] = await Promise.all([
      supabase.from('tasks').select('id, estimated_minutes, elapsed_minutes').eq('id', task_id).maybeSingle(),
      supabase.from('tasks').select('id').eq('parent_task_id', task_id).limit(1),
    ]);
    if (taskErr) throw taskErr;
    if (!task) return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    if (children?.length) return NextResponse.json({ error: 'This task has subtasks: plan the subtasks instead' }, { status: 400 });

    const minutes = Number.isFinite(planned_minutes) && planned_minutes > 0 ? Math.round(planned_minutes) : remainingMinutes(task);
    const { data: plan, error } = await supabase
      .from('plan_blocks')
      .insert({ task_id, planned_start: new Date(planned_start).toISOString(), planned_minutes: minutes })
      .select('id')
      .single();
    if (error) throw error;

    return NextResponse.json({ id: plan.id }, { status: 201 });
  } catch (err) {
    console.error('[POST /api/plan]', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Failed to plan task' }, { status: 500 });
  }
}
