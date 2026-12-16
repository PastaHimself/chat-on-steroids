/**
 * The serializable part of /instant. The main process serializes transitions for each
 * run and saves a claim BEFORE asking the broker to send it. A restored claim never
 * becomes pending again, even if delivery was ambiguous. Reports are not approvals.
 */
import { z } from 'zod';
import { instantPlanSchema, instantTaskSchema, instantWorkerCountSchema, type InstantPlan } from './instant-plan.js';

const timestamp = z.number().int().nonnegative();
const worker = z.string().min(1).max(128).refine(id => id.trim() === id);
const evidence = z.string().trim().min(1).max(4000);
const queueTask = instantTaskSchema.extend({
  status: z.enum(['pending', 'running', 'review', 'passed', 'blocked', 'cancelled']),
  dispatchId: z.string().min(1).max(97).optional(),
  workerId: worker.optional(),
  report: evidence.optional(),
  note: evidence.optional()
});
export type InstantQueueTask = z.infer<typeof queueTask>;
export type InstantQueueAction = 'approve' | 'pause' | 'resume' | 'cancel';

function dependenciesPassed(task: InstantQueueTask, tasks: InstantQueueTask[]): boolean {
  return task.dependsOn.every(id => tasks.some(dep => dep.id === id && dep.status === 'passed'));
}

/** A broken snapshot must not turn into a fresh plan, a successful check or a second dispatch. */
export const instantQueueSchema = z.object({
  runId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  status: z.enum(['approval', 'running', 'paused', 'blocked', 'completed', 'cancelled']),
  maxWorkers: instantWorkerCountSchema,
  notBefore: timestamp,
  tasks: z.array(queueTask)
}).strict().refine(({ runId, status, maxWorkers, tasks }) => {
  const plan = { tasks: tasks.map(({ id, task, verify, dependsOn, resultFormat }) => ({ id, task, verify, dependsOn, resultFormat })) };
  if (!instantPlanSchema.safeParse(plan).success) return false;
  const running = tasks.filter(task => task.status === 'running');
  if (running.length > maxWorkers || new Set(running.map(task => task.workerId)).size !== running.length) return false;
  if (status === 'approval' && !tasks.every(task => task.status === 'pending')) return false;
  if (status === 'cancelled') {
    if (tasks.some(task => ['pending', 'running', 'review'].includes(task.status))) return false;
  } else {
    if (tasks.some(task => task.status === 'cancelled')) return false;
    if ((status === 'blocked') !== tasks.some(task => task.status === 'blocked')) return false;
  }
  if ((status === 'completed') !== tasks.every(task => task.status === 'passed')) return false;
  return tasks.every(task => {
    const dispatched = task.dispatchId !== undefined;
    if (dispatched !== (task.workerId !== undefined)) return false;
    if (dispatched && (task.dispatchId !== `${runId}:${task.id}` || !dependenciesPassed(task, tasks))) return false;
    switch (task.status) {
      case 'pending': return !dispatched && !task.report && !task.note;
      case 'running': return dispatched && !task.report && !task.note;
      case 'review': return dispatched && !!task.report && !task.note;
      case 'passed': return dispatched && !!task.report && !!task.note;
      case 'blocked': return dispatched && !!task.note;
      case 'cancelled': return !task.note && (!task.report || dispatched);
    }
  });
}, 'Inconsistent Instant queue.');
export type InstantQueue = z.infer<typeof instantQueueSchema>;

export function createInstantQueue(plan: InstantPlan, maxWorkers: number, runId: string, notBefore = 0): InstantQueue {
  return instantQueueSchema.parse({
    runId, maxWorkers, notBefore, status: 'approval',
    tasks: instantPlanSchema.parse(plan).tasks.map(task => ({ ...task, status: 'pending' }))
  });
}

export function controlInstantQueue(queue: InstantQueue, action: InstantQueueAction): InstantQueue {
  if (queue.status === 'completed' || queue.status === 'cancelled') return queue;
  if (action === 'cancel') {
    const tasks = queue.tasks.map(task => task.status === 'passed' || task.status === 'blocked'
      ? task : { ...task, status: 'cancelled' as const });
    return { ...queue, tasks, status: 'cancelled' };
  }
  if (action === 'approve' && queue.status === 'approval') return { ...queue, status: 'running' };
  if (action === 'pause' && queue.status === 'running') return { ...queue, status: 'paused' };
  if (action === 'resume' && queue.status === 'paused') return { ...queue, status: 'running' };
  return queue;
}

function nextReady(queue: InstantQueue): InstantQueueTask | undefined {
  if (queue.status !== 'running' || queue.tasks.filter(task => task.status === 'running').length >= queue.maxWorkers) return;
  return queue.tasks.find(task => task.status === 'pending' && dependenciesPassed(task, queue.tasks));
}

/** Epoch ms, 0 for immediate, null if progress requires a report, review or user action. */
export function nextInstantWakeAt(queue: InstantQueue): number | null {
  return nextReady(queue) ? queue.notBefore : null;
}

function replaceTask(queue: InstantQueue, updated: InstantQueueTask): InstantQueue {
  const tasks = queue.tasks.map(task => task.id === updated.id ? updated : task);
  return { ...queue, tasks };
}

type ClaimedTask = InstantQueueTask & { status: 'running'; dispatchId: string; workerId: string };

export function claimInstantTask(queue: InstantQueue, now: number, workerId: string):
  { queue: InstantQueue; task: ClaimedTask } | null {
  if (!timestamp.safeParse(now).success || now < queue.notBefore || !worker.safeParse(workerId).success) return null;
  if (queue.tasks.some(task => task.status === 'running' && task.workerId === workerId)) return null;
  const ready = nextReady(queue);
  if (!ready) return null;
  const task: ClaimedTask = { ...ready, status: 'running', dispatchId: `${queue.runId}:${ready.id}`, workerId };
  return { queue: replaceTask(queue, task), task };
}

export function blockInstantTask(queue: InstantQueue, dispatchId: string, reason: string): InstantQueue {
  const task = queue.tasks.find(item => item.dispatchId === dispatchId);
  if (!task || (task.status !== 'running' && task.status !== 'review')) return queue;
  const detail = evidence.safeParse(reason);
  const note = detail.success ? detail.data : 'Unable to verify this assignment. Check the worker before starting a new run.';
  return { ...replaceTask(queue, { ...task, status: 'blocked', note }), status: 'blocked' };
}

export function reportInstantTask(queue: InstantQueue, dispatchId: string, workerId: string, report: string): InstantQueue {
  const task = queue.tasks.find(item => item.dispatchId === dispatchId);
  if (task?.status !== 'running' || task.workerId !== workerId) return queue;
  const result = evidence.safeParse(report);
  if (!result.success) return blockInstantTask(queue, dispatchId, 'The worker did not return a usable report.');
  return replaceTask(queue, { ...task, status: 'review', report: result.data });
}

export function reviewInstantTask(queue: InstantQueue, dispatchId: string, passed: boolean, note: string, notBefore = 0): InstantQueue {
  const task = queue.tasks.find(item => item.dispatchId === dispatchId);
  if (task?.status !== 'review') return queue;
  if (passed !== true) return blockInstantTask(queue, dispatchId, note);
  const proof = evidence.safeParse(note);
  if (!proof.success || !timestamp.safeParse(notBefore).success) {
    return blockInstantTask(queue, dispatchId, 'Missing or invalid verification. The queue did not advance.');
  }
  const next = replaceTask(queue, { ...task, status: 'passed', note: proof.data });
  next.notBefore = Math.max(queue.notBefore, notBefore);
  if (next.tasks.every(item => item.status === 'passed')) next.status = 'completed';
  return next;
}
