/**
 * The serializable part of /instant. The main process serializes transitions for each
 * run and saves a claim BEFORE asking the broker to send it. A restored claim never
 * becomes pending again, even if delivery was ambiguous. Reports are not approvals.
 */
import { z } from 'zod';
import { instantPlanSchema, instantTaskSchema, instantWorkerCountSchema, type InstantPlan } from './instant-plan.js';

const timestamp = z.number().int().nonnegative();
const worker = z.string().min(1).max(128).refine(id => id.trim() === id);
const evidence = z.string().trim().min(1).max(8000);
const shortNote = z.string().trim().min(1).max(2000);
const queueTask = instantTaskSchema.extend({
  status: z.enum(['pending', 'running', 'review', 'passed', 'blocked', 'cancelled']),
  dispatchId: z.string().min(1).max(100).optional(),
  // A correction is a new allocation of the SAME approved task. Never reuse its send permit.
  attempt: z.number().int().min(1).max(2).optional(),
  previousReport: evidence.optional(),
  feedback: z.string().trim().min(1).max(1000).optional(),
  reviewState: z.enum(['submitted', 'manual']).optional(),
  reviewReason: z.string().trim().min(1).max(1000).optional(),
  workerId: worker.optional(),
  report: evidence.optional(),
  acceptedAt: timestamp.optional(),
  note: shortNote.optional()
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
  // New runs opt in at Start. Old saved runs keep their original approval semantics.
  primeReviewed: z.literal(true).optional(),
  tasks: z.array(queueTask)
}).strict().refine(({ runId, status, maxWorkers, tasks, primeReviewed }) => {
  const plan = { tasks: tasks.map(({ id, task, verify, dependsOn, resultFormat, readOnly }) => ({ id, task, verify, dependsOn, resultFormat, readOnly })) };
  if (!instantPlanSchema.safeParse(plan).success) return false;
  const running = tasks.filter(task => task.status === 'running');
  if (running.length > maxWorkers || new Set(running.map(task => task.workerId)).size !== running.length) return false;
  if (status === 'approval' && !tasks.every(task => task.status === 'pending')) return false;
  if (status === 'cancelled') {
    if (tasks.some(task => ['pending', 'running', 'review'].includes(task.status))) return false;
  } else {
    if (tasks.some(task => task.status === 'cancelled')) return false;
    const blocked = tasks.some(task => task.status === 'blocked');
    if ((status === 'blocked') !== (blocked && (!primeReviewed || !canStillProgress(tasks)))) return false;
  }
  if ((status === 'completed') !== tasks.every(task => task.status === 'passed')) return false;
  return tasks.every(task => {
    const dispatched = task.dispatchId !== undefined;
    if (dispatched !== (task.workerId !== undefined)) return false;
    if (task.acceptedAt !== undefined && task.status !== 'passed') return false;
    if (task.reviewState && (!primeReviewed || task.status !== 'review')) return false;
    if ((task.reviewState === 'manual') !== !!task.reviewReason) return false;
    if (task.attempt && (!primeReviewed || !task.previousReport || !task.feedback)) return false;
    if (!task.attempt && (task.previousReport || task.feedback)) return false;
    if (dispatched && (task.dispatchId !== instantAttemptId(runId, task.id, task.attempt) || !dependenciesPassed(task, tasks))) return false;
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

export function instantAttemptId(runId: string, taskId: string, attempt = 0): string {
  return `${runId}${attempt ? '_r' + attempt : ''}:${taskId}`;
}

function canStillProgress(tasks: InstantQueueTask[]): boolean {
  return tasks.some(t => t.status === 'running' || t.status === 'review' ||
    (t.status === 'pending' && dependenciesPassed(t, tasks)));
}

export function createInstantQueue(plan: InstantPlan, maxWorkers: number, runId: string, notBefore = 0, primeReviewed = false): InstantQueue {
  return instantQueueSchema.parse({
    runId, maxWorkers, notBefore, status: 'approval', ...(primeReviewed ? { primeReviewed: true } : {}),
    tasks: instantPlanSchema.parse(plan).tasks.map(task => ({ ...task, status: 'pending' }))
  });
}

export function controlInstantQueue(queue: InstantQueue, action: InstantQueueAction): InstantQueue {
  if (queue.status === 'completed' || queue.status === 'cancelled') return queue;
  if (action === 'cancel') {
    const tasks = queue.tasks.map(task => task.status === 'passed' || task.status === 'blocked'
      ? task : { ...task, reviewState: undefined, reviewReason: undefined, status: 'cancelled' as const });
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
  const task: ClaimedTask = { ...ready, status: 'running', dispatchId: instantAttemptId(queue.runId, ready.id, ready.attempt), workerId };
  return { queue: replaceTask(queue, task), task };
}

export function blockInstantTask(queue: InstantQueue, dispatchId: string, reason: string): InstantQueue {
  const task = queue.tasks.find(item => item.dispatchId === dispatchId);
  if (!task || (task.status !== 'running' && task.status !== 'review')) return queue;
  // Validate the full reason first; only truncate for storage after validation passes.
  const detail = shortNote.safeParse(reason);
  const note = detail.success ? detail.data
    : reason.trim().length > 0 ? reason.trim().slice(0, 2000)
    : 'Unable to verify this assignment. Check the worker before starting a new run.';
  const next = replaceTask(queue, { ...task, status: 'blocked', reviewState: undefined, reviewReason: undefined, note });
  if (!queue.primeReviewed || !canStillProgress(next.tasks)) next.status = 'blocked';
  return next;
}

export function reportInstantTask(queue: InstantQueue, dispatchId: string, workerId: string, report: string): InstantQueue {
  const task = queue.tasks.find(item => item.dispatchId === dispatchId);
  if (task?.status !== 'running' || task.workerId !== workerId) return queue;
  const result = evidence.safeParse(report);
  if (!result.success) return blockInstantTask(queue, dispatchId, 'The worker did not return a usable report.');
  return replaceTask(queue, { ...task, status: 'review', report: result.data });
}

export function reviewInstantTask(queue: InstantQueue, dispatchId: string, passed: boolean, note: string, notBefore = 0, acceptedAt?: number): InstantQueue {
  const task = queue.tasks.find(item => item.dispatchId === dispatchId);
  if (task?.status !== 'review') return queue;
  if (passed !== true) return blockInstantTask(queue, dispatchId, note);
  const proof = shortNote.safeParse(note);
  if (!proof.success || !timestamp.safeParse(notBefore).success || (acceptedAt !== undefined && !timestamp.safeParse(acceptedAt).success)) {
    return blockInstantTask(queue, dispatchId, 'Missing or invalid verification. The queue did not advance.');
  }
  const next = replaceTask(queue, { ...task, status: 'passed', reviewState: undefined, reviewReason: undefined, note: proof.data, ...(acceptedAt !== undefined ? { acceptedAt } : {}) });
  next.notBefore = Math.max(queue.notBefore, notBefore);
  if (next.tasks.every(item => item.status === 'passed')) next.status = 'completed';
  else if (queue.primeReviewed && next.tasks.some(item => item.status === 'blocked') && !canStillProgress(next.tasks)) next.status = 'blocked';
  return next;
}

/** Only a valid report (never an uncertain dispatch) can create a scoped evidence correction. */
export function correctInstantTask(queue: InstantQueue, dispatchId: string, feedback: string): InstantQueue {
  const task = queue.tasks.find(t => t.dispatchId === dispatchId);
  if (!queue.primeReviewed || task?.status !== 'review' || !task.report) return queue;
  if (!feedback.trim() || feedback.length > 1000) return blockInstantTask(queue, dispatchId, 'Invalid correction request.');
  if ((task.attempt ?? 0) >= 2) return blockInstantTask(queue, dispatchId, 'Correction limit reached: ' + feedback);
  return replaceTask(queue, { ...task, status: 'pending', attempt: (task.attempt ?? 0) + 1,
    previousReport: task.report, feedback: feedback.trim(), dispatchId: undefined, workerId: undefined,
    report: undefined, note: undefined, reviewState: undefined, reviewReason: undefined });
}
