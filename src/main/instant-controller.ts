import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { instantNonPlanSchema, instantPlanSchema, type InstantNonPlan, type InstantPlan } from '../shared/instant-plan.js';
import {
  createInstantQueue, controlInstantQueue, claimInstantTask, reportInstantTask, reviewInstantTask,
  correctInstantTask, instantAttemptId, blockInstantTask, nextInstantWakeAt, instantQueueSchema, type InstantQueue, type InstantQueueTask
} from '../shared/instant-queue.js';
import type { InstantWorkerJob, InstantWorkerRef } from './instant-worker.js';

const id = z.string().min(1).max(128);
const MAX_RUNS = 40;
const DRAFT_TTL = 30 * 60_000;
const MAX_WAIT = 24 * 60 * 60_000;

const scopeSchema = z.object({ sessionId: id, projectId: id.nullable(), conversationId: id, profileId: id }).strict();
const storedRunSchema = scopeSchema.extend({
  queue: instantQueueSchema,
  createdAt: z.number().int().nonnegative().optional(), updatedAt: z.number().int().nonnegative().optional(),
  model: id,
  refs: z.record(z.string().max(130), z.object({ runId: id, workerId: id }).strict()),
  message: z.string().max(4000).optional(),
  waitForSlot: z.number().int().nonnegative().optional(),
  sendPermits: z.array(z.string().max(130)).max(72).optional(),
  primeReview: z.discriminatedUnion('state', [
    z.object({ state: z.enum(['queued', 'submitted', 'unavailable']) }).strict(),
    z.object({ state: z.literal('complete'), summary: z.string().trim().min(1).max(2500) }).strict()
  ]).optional()
}).strict();
const storeSchema = z.object({ version: z.literal(1), runs: z.array(storedRunSchema).max(MAX_RUNS) }).strict();
type Scope = z.infer<typeof scopeSchema>;
type Run = z.infer<typeof storedRunSchema>;
// Only ephemeral planner output can lack a target. A saved run always has its exact chat.
type DraftScope = Scope | (Pick<Scope, 'profileId' | 'projectId'> & { sessionId: null; conversationId: null });
type Draft = DraftScope & { plan: InstantPlan; planId: string; createdAt: number; model: string; concurrency: number; idea: string };

export const instantDraftRequestSchema = z.object({
  idea: z.string().trim().min(1).max(12000), sessionId: id.nullable(), projectId: id.nullable(),
  concurrency: z.number().int().min(1).max(8).optional()
}).strict();
export const instantStartRequestSchema = z.object({
  planId: z.string().uuid(), concurrency: z.number().int().min(1).max(8),
  notBefore: z.number().int().nonnegative().optional()
}).strict();
export const instantControlRequestSchema = z.object({
  runId: z.string().uuid(),
  action: z.enum(['pause', 'resume', 'cancel', 'accept-result', 'reject-result']),
  dispatchId: z.string().min(1).max(130).optional()
}).strict();
export type InstantDraftRequest = z.infer<typeof instantDraftRequestSchema>;
export type InstantStartRequest = z.infer<typeof instantStartRequestSchema>;
export type InstantControlRequest = z.infer<typeof instantControlRequestSchema>;
export type InstantDraftView = { planId: string; tasks: InstantPlan['tasks']; workerModel: string };
export type InstantComposerReply = InstantDraftView | InstantNonPlan;
export type InstantView = InstantQueue & Pick<Scope, 'sessionId' | 'projectId'> & {
  message?: string; stale?: boolean; createdAt?: number; updatedAt?: number;
  primeReviewState?: 'queued' | 'submitted' | 'unavailable' | 'complete';
  primeSummary?: string;
};

type WorkerOutcome = { status: 'running' } | { status: 'done' | 'blocked'; result: string };
export type InstantTaskReviewInput = {
  task: string; verify: string; report: string; formatCheck: boolean | null; attempt: number; priorFeedback?: string;
};
export type InstantTaskVerdict = { decision: 'accept' | 'correct' | 'block'; reason: string };
const verdictSchema = z.object({
  decision: z.enum(['accept', 'correct', 'block']), reason: z.string().trim().min(1).max(1000)
}).strict();

export interface InstantControllerDeps {
  load(): Promise<unknown>;
  save(state: unknown): Promise<void>;
  session(sessionId: string): Promise<{ conversationId: string; projectId: string | null } | null>;
  profileId?(): string;
  draftPlan(idea: string, concurrency: number, model: string): Promise<InstantPlan | InstantNonPlan>;
  openChat?(opening: { planId: string; projectId: string | null; profileId: string; model: string; idea: string; createdAt: number; tasks?: InstantPlan['tasks'] },
    current: () => boolean): Promise<{ sessionId: string; conversationId: string }>;
  reviewPrime?(tasks: Array<Pick<InstantQueueTask, 'id' | 'task' | 'verify'> & { report: string; note: string }>,
    model: string, signal: AbortSignal, profileId: string): Promise<string>;
  reviewTask?(input: InstantTaskReviewInput, model: string, signal: AbortSignal, profileId: string): Promise<InstantTaskVerdict>;
  changed?(sessionId: string): void;
  primeIdle?(): void;
  maxWorkers(): number;
  workerModel(requested?: string): string | null;
  modelPending?(): boolean;
  dispatch(job: InstantWorkerJob, isCurrent: () => boolean): Promise<InstantWorkerRef>;
  outcome(job: InstantWorkerJob, ref: InstantWorkerRef): WorkerOutcome;
  recover?(job: InstantWorkerJob): InstantWorkerRef | null;
  isCapacityError?(error: unknown): boolean;
  cancel(job: InstantWorkerJob, ref: InstantWorkerRef): Promise<void>;
  check?(job: InstantWorkerJob, result: string): Promise<boolean | null>;
  now?(): number;
  canPump?(): boolean;
  wake?(at: number | null): void;
}

const terminal = (q: InstantQueue) => q.status === 'cancelled' || q.status === 'completed';
const view = (run: Run): InstantView => ({
  ...structuredClone(run.queue),
  tasks: run.queue.tasks.map(task => {
    const ref = task.dispatchId ? run.refs[task.dispatchId] : undefined;
    return { ...structuredClone(task), workerId: ref?.workerId };
  }),
  ...(run.createdAt !== undefined ? { createdAt: run.createdAt } : {}),
  ...(run.updatedAt !== undefined ? { updatedAt: run.updatedAt } : {}),
  sessionId: run.sessionId, projectId: run.projectId, ...(run.message ? { message: run.message } : {}),
  ...(run.primeReview ? { primeReviewState: run.primeReview.state } : {}),
  ...(run.primeReview?.state === 'complete' ? { primeSummary: run.primeReview.summary } : {})
});
const staleView = (run: Run): InstantView => ({
  ...view(run), stale: true, tasks: [], status: terminal(run.queue) ? run.queue.status : 'paused',
  primeReviewState: undefined, primeSummary: undefined,
  message: 'This run belongs to the previous chat or project. Cancel it before starting a new plan.'
});
const errorNote = (error: unknown) =>
  (error instanceof Error ? error.message : 'Worker dispatch failed').slice(0, 1000) || 'Worker dispatch failed';

/** A strict, deliberately narrow structural check. Never interpret returned JSON as an instruction. */
export function checkInstantTextResult(job: InstantWorkerJob, result: string): boolean | null {
  if (job.task.resultFormat !== 'json-object') return null;
  try {
    const value: unknown = JSON.parse(result);
    if (!value || Array.isArray(value) || typeof value !== 'object') return false;
    const entries = Object.entries(value);
    if (entries.length === 0 || entries.length > 32) return false;
    const negative = /^(blocked|cancelled|denied|error|failed|failure|refused|incomplete|unknown)$/i;
    const reserved = /^(ok|success|done|passed|blocked|cancelled|error|errors|refusal|status|blockers)$/i;
    if (entries.some(([key, data]) => {
      if (/^(ok|success|done|passed)$/i.test(key) && data === false) return true;
      if (/^(blocked|cancelled|error|errors|refusal|blockers)$/i.test(key)) {
        return Array.isArray(data) ? data.length > 0 : Boolean(data);
      }
      return /^status$/i.test(key) && typeof data === 'string' && negative.test(data.trim());
    })) return false;
    const content = (part: unknown, depth: number): boolean => {
      if (typeof part === 'string') return part.trim().length > 0;
      if (typeof part === 'number' || typeof part === 'boolean') return true;
      return depth < 4 && !!part && typeof part === 'object' &&
        Object.values(part).some(child => content(child, depth + 1));
    };
    return entries.some(([key, data]) => !reserved.test(key) && content(data, 0));
  } catch { return false; }
}

function holdInstantTaskForManualReview(queue: InstantQueue, dispatchId: string, reason: string): InstantQueue {
  return { ...queue, tasks: queue.tasks.map(task => task.dispatchId === dispatchId
    ? { ...task, reviewState: 'manual', reviewReason: reason } : task) };
}

export function createInstantController(deps: InstantControllerDeps) {
  let chain: Promise<unknown> = Promise.resolve();
  let runs: Run[] | undefined;
  let drafting = false;
  let reviewDeferredForDraft = false;
  let reviewing: { runId: string; dispatchId?: string; cancel: AbortController } | null = null;
  let persistenceBlocked = false;
  // A capacity refusal may itself mutate/park a dormant broker family, emitting another
  // generic swarm notification. Only real released capacity or a newly started process
  // can retry that refusal; the serialized queue must not loop on its own notifications.
  let capacityEpoch = 0;
  const waitingEpoch = new Map<string, number>();
  const drafts = new Map<string, Draft>();
  const opening = new Set<string>();
  const stopRequests = new Map<string, number>();
  const now = deps.now ?? Date.now;
  const profileId = () => deps.profileId?.() ?? 'default';

  function serial<T>(work: () => Promise<T>): Promise<T> {
    const queued = chain.then(work);
    chain = queued.catch(() => undefined);
    return queued;
  }
  async function load() {
    if (runs) return runs;
    const stored = await deps.load();
    if (stored === null) return runs = [];
    const parsed = storeSchema.safeParse(stored);
    if (!parsed.success ||
      new Set(parsed.data.runs.map(run => run.queue.runId)).size !== parsed.data.runs.length ||
      new Set(parsed.data.runs.filter(run => !terminal(run.queue)).map(run => run.sessionId)).size !== parsed.data.runs.filter(run => !terminal(run.queue)).length
    ) throw new Error('Instant Mode could not read its saved queues. It will not resend work.');
    return runs = parsed.data.runs;
  }
  async function save(next: Run[]) {
    try {
      await deps.save({ version: 1, runs: next });
      persistenceBlocked = false;
      for (const run of next) {
        if (runs?.includes(run)) continue;
        try { deps.changed?.(run.sessionId); } catch { /* Notification is not a storage failure. */ }
      }
    } catch (error) {
      // Durable storage may retry this exact snapshot. In memory, keep the same conservative
      // state and never dispatch while a claim, result, pause or cancellation lacks a receipt.
      persistenceBlocked = true;
      throw error;
    } finally { runs = next; }
  }
  async function replace(run: Run) {
    await save((await load()).map(old => old.queue.runId === run.queue.runId ? { ...run, updatedAt: now() } : old));
  }
  async function scopeCurrent(scope: Scope): Promise<boolean> {
    try {
      const current = await deps.session(scope.sessionId);
      return !!current && current.conversationId === scope.conversationId && current.projectId === scope.projectId &&
        profileId() === scope.profileId;
    } catch { return false; }
  }
  function ensureWorkerCount(concurrency: number) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > Math.min(8, deps.maxWorkers())) {
      throw new Error('Choose a worker count within the current multi-agent limit.');
    }
  }
  function jobFor(run: Run, task: InstantQueueTask): InstantWorkerJob {
    const dependencies = run.queue.tasks.filter(dependency => task.dependsOn.includes(dependency.id) && dependency.status === 'passed');
    const share = Math.floor(3400 / Math.max(1, dependencies.length));
    const context = dependencies.map(dependency => {
      const result = dependency.report ?? '';
      let excerpt = result.slice(0, share);
      while (JSON.stringify({ id: dependency.id, excerpt, truncated: excerpt.length < result.length }).length > share && excerpt.length) {
        excerpt = excerpt.slice(0, Math.floor(excerpt.length / 2));
      }
      return { id: dependency.id, excerpt, truncated: excerpt.length < result.length };
    });
    return {
      ...(task.attempt && task.feedback && task.previousReport ? {
        correction: { attempt: task.attempt, priorReport: task.previousReport, feedback: task.feedback,
          priorRef: run.refs[instantAttemptId(run.queue.runId, task.id, task.attempt - 1)]! }
      } : {}),
      assignmentId: task.dispatchId!, conversationId: run.conversationId, sessionId: run.sessionId,
      projectId: run.projectId, profileId: run.profileId, model: run.model,
      task: { id: task.id, task: task.task, verify: task.verify, dependsOn: task.dependsOn,
        ...(task.readOnly ? { readOnly: true as const } : {}), ...(task.resultFormat ? { resultFormat: task.resultFormat } : {}) },
      ...(context.length ? { context: JSON.stringify(context) } : {})
    };
  }
  async function reconcile(run: Run): Promise<Run> {
    if (terminal(run.queue)) return run;
    for (const task of run.queue.tasks) {
      if (task.status !== 'running' || !task.dispatchId || !task.workerId) continue;
      const job = jobFor(run, task);
      const ref = run.refs[task.dispatchId] ?? deps.recover?.(job);
      if (!ref) {
        run = { ...run, queue: blockInstantTask(run.queue, task.dispatchId, 'Delivery is unconfirmed after interruption. Nothing is resent.') };
        await replace(run);
        continue;
      }
      if (!run.refs[task.dispatchId]) {
        run = { ...run, refs: { ...run.refs, [task.dispatchId]: ref } };
        await replace(run);
      }
      let result: WorkerOutcome;
      try { result = deps.outcome(job, ref); }
      catch { result = { status: 'blocked', result: 'Worker result could not be verified. Nothing is resent.' }; }
      if (result.status === 'running') continue;
      const report = result.result.trim();
      // Reports up to the queue evidence limit (8000) are stored whole. Longer reports
      // from a blocked worker keep their blocker; longer done reports are fitted by the
      // broker before they reach here, so this is a final safety net, not the normal path.
      if (result.status === 'blocked' || !report || report.length > 8000) {
        const note = report.length > 8000 ? 'The worker result exceeded the verification limit. Open the worker chat for the full report.'
          : report || 'The worker did not report a usable result.';
        run = { ...run, queue: blockInstantTask(run.queue, task.dispatchId, note.slice(0, 2000)) };
      } else {
        const queue = reportInstantTask(run.queue, task.dispatchId, task.workerId, report);
        // Persist the report before a possibly asynchronous checker so recovery never invents success.
        run = { ...run, queue };
      }
      await replace(run);
    }
    if (!run.queue.primeReviewed && deps.check && ['running','paused'].includes(run.queue.status)) {
      for (const task of run.queue.tasks) {
        if (task.status !== 'review' || !task.dispatchId || !task.report) continue;
        const passed = await deps.check(jobFor(run, task), task.report);
        if (passed === null) continue;
        run = { ...run, queue: reviewInstantTask(run.queue, task.dispatchId, passed,
          passed ? 'Automatic check passed: non-empty JSON object. Content was not independently verified.' :
            'Automatic result format check failed.', 0, now()) };
        await replace(run);
      }
    }
    return run;
  }

  // The committed worker report is the only trigger. Reserve the exact review durably before
  // sending; never redo a possibly-sent model turn on restart or accept a stale verdict.
  async function beginTaskReview(original: Run): Promise<Run> {
    let run = original;
    if (!run.queue.primeReviewed || run.queue.status !== 'running') return run;
    for (const t of run.queue.tasks) {
      if (t.status !== 'review' || t.reviewState === 'manual' || !t.dispatchId || !t.report) continue;
      const runId = run.queue.runId, dispatchId = t.dispatchId;
      if (t.reviewState === 'submitted') {
        if (reviewing?.runId === runId && reviewing.dispatchId === dispatchId) continue;
        run = { ...run, queue: holdInstantTaskForManualReview(run.queue, dispatchId,
          'Prime review was interrupted before its verdict was saved. Inspect the worker report; nothing was resent.') };
        await replace(run);
        continue;
      }
      if (reviewing) continue;
      if (drafting) { reviewDeferredForDraft = true; continue; }
      if (deps.modelPending?.()) continue;
      if (!deps.reviewTask || deps.workerModel(run.model) !== run.model || deps.maxWorkers() < 1) {
        run = { ...run, queue: holdInstantTaskForManualReview(run.queue, dispatchId,
          'The approved Instant Prime was unavailable. Inspect the worker report; it was not accepted.') };
        await replace(run);
        continue;
      }
      if (persistenceBlocked || stopRequests.has(runId) || deps.canPump?.() === false || !await scopeCurrent(run)) break;
      const owner = { runId, dispatchId, cancel: new AbortController() };
      reviewing = owner;
      run = { ...run, queue: { ...run.queue, tasks: run.queue.tasks.map(task => task.dispatchId === dispatchId
        ? { ...task, reviewState: 'submitted' as const } : task) } };
      try { await replace(run); } catch (error) { reviewing = null; throw error; }
      const pinned = run, report = t.report;
      const allowed = async () => !owner.cancel.signal.aborted && deps.canPump?.() !== false &&
        deps.maxWorkers() > 0 && deps.workerModel(pinned.model) === pinned.model && await scopeCurrent(pinned);
      void (async () => {
        let deferReview = false;
        let verdict: InstantTaskVerdict | null = null;
        try {
          const formatCheck = deps.check ? await deps.check(jobFor(pinned, t), report) : null;
          const live = await allowed();
          const beforeSend = runs?.find(candidate => candidate.queue.runId === runId);
          if (beforeSend?.queue.status === 'paused' || stopRequests.has(runId) ||
              (!live && deps.modelPending?.())) deferReview = true;
          if (!deferReview && live && beforeSend?.queue.status === 'running' && !owner.cancel.signal.aborted) {
            if (formatCheck === false) {
              verdict = { decision: 'correct', reason: 'The result failed the required format check. Supply valid evidence without repeating actions.' };
            } else {
              const response = await deps.reviewTask!({
                task: t.task, verify: t.verify, report, formatCheck, attempt: t.attempt ?? 0,
                ...(t.feedback ? { priorFeedback: t.feedback } : {})
              }, pinned.model, owner.cancel.signal, pinned.profileId);
              const checked = verdictSchema.safeParse(response);
              if (checked.success) verdict = checked.data;
            }
          }
        } catch { /* Unsupported model, malformed evidence and unknown delivery all fail closed. */ }
        try {
          await serial(async () => {
            const latest = (await load()).find(x => x.queue.runId === runId);
            const current = latest?.queue.tasks.find(task => task.dispatchId === dispatchId);
            if (!latest || !current || current.status !== 'review' || current.reviewState !== 'submitted' ||
                current.report !== report || latest.queue.status === 'cancelled') return;
            if (deferReview && !owner.cancel.signal.aborted) {
              // No model call was made; unlike an interrupted submitted request this can
              // safely be reviewed after the pause or discovery has ended.
              await replace({ ...latest, queue: { ...latest.queue, tasks: latest.queue.tasks.map(task =>
                task.dispatchId === dispatchId ? { ...task, reviewState: undefined } : task) } });
              return;
            }
            if (persistenceBlocked || !await allowed() || owner.cancel.signal.aborted) {
              verdict = { decision: 'block', reason: 'Prime review lost its original scope. No work was released.' };
            }
            // Text-only evidence can establish answer quality, never that a real-world action occurred.
            const queue = !verdict || (verdict.decision === 'accept' && !current.readOnly && current.resultFormat !== 'json-object')
              ? holdInstantTaskForManualReview(latest.queue, dispatchId,
                verdict?.reason ?? 'Prime review did not return a usable verdict. Inspect the worker report; nothing was resent.')
              : verdict.decision === 'accept' ? reviewInstantTask(latest.queue, dispatchId, true, verdict.reason, 0, now()) :
                verdict.decision === 'correct' ? correctInstantTask(latest.queue, dispatchId, verdict.reason) :
                  blockInstantTask(latest.queue, dispatchId, verdict.reason);
            await replace({ ...latest, queue });
          });
        } catch { /* A missing durable result is never authority to send. */ }
        finally { if (reviewing === owner) reviewing = null; deps.primeIdle?.(); }
      })();
    }
    return run;
  }

  // A logical Instant prime synthesizes already reviewed worker reports once.
  // Never hold the queue's serial lock during a model turn; status and stop remain interactive.
  async function beginPrimeReview(run: Run) {
    const runId = run.queue.runId;
    if (!run.primeReview || run.queue.status !== 'completed') return;
    if (run.primeReview.state === 'submitted' && reviewing?.runId !== runId) {
      // A restart lost the response observer. Never resubmit a possibly sent review.
      await replace({ ...run, primeReview: { state: 'unavailable' } });
      return;
    }
    if (run.primeReview.state !== 'queued' || reviewing) return;
    if (drafting) { reviewDeferredForDraft = true; return; }
    if (reviewing || drafting || persistenceBlocked || stopRequests.has(runId) || deps.canPump?.() === false) return;
    if (!await scopeCurrent(run)) return; // Hide from other accounts or renamed/moved chats without changing their history.
    if (deps.modelPending?.()) return;
    if (!deps.reviewPrime || deps.maxWorkers() < 1 || deps.workerModel(run.model) !== run.model) {
      // Accepted worker answers are already durable. Stop waiting for a model that cannot report.
      await replace({ ...run, primeReview: { state: 'unavailable' } });
      return;
    }
    const owner = { runId, cancel: new AbortController() };
    reviewing = owner;
    try {
      await replace({ ...run, primeReview: { state: 'submitted' } });
    } catch (error) {
      reviewing = null;
      throw error;
    }
    const inputs = run.queue.tasks.map(({ id, task, verify, report, note }) =>
      ({ id, task, verify, report: report ?? '', note: note ?? '' }));
    const current = async () => !owner.cancel.signal.aborted && deps.canPump?.() !== false &&
      !stopRequests.has(runId) && deps.maxWorkers() > 0 && deps.workerModel(run.model) === run.model && await scopeCurrent(run);
    void (async () => {
      let summary: string | null = null;
      let deferReview = false;
      try {
        const live = await current();
        if (!live && deps.modelPending?.() && !stopRequests.has(runId) && !owner.cancel.signal.aborted) deferReview = true;
        if (live && !owner.cancel.signal.aborted) {
          const result = (await deps.reviewPrime!(inputs, run.model, owner.cancel.signal, run.profileId)).trim();
          if (result && result.length <= 2500 && await current() && !owner.cancel.signal.aborted) summary = result;
        }
      } catch { /* The reviewed worker outcomes stay available without an advisory summary. */ }
      try {
        await serial(async () => {
          const latest = (await load()).find(candidate => candidate.queue.runId === runId);
          if (!latest || latest.queue.status !== 'completed' || latest.primeReview?.state !== 'submitted') return;
          await replace({ ...latest, primeReview: deferReview && !owner.cancel.signal.aborted
            ? { state: 'queued' } : summary && await current()
              ? { state: 'complete', summary } : { state: 'unavailable' } });
        });
      } catch { /* A failed receipt is never an instruction to resend the review. */ }
      finally {
        if (reviewing === owner) reviewing = null;
        deps.primeIdle?.();
      }
    })();
  }

  // Preserve the approved plan ceiling, but apply lower live settings to future claims.
  // Already admitted workers may finish; a new one waits for an available slot.
  function atLiveLimit(queue: InstantQueue) {
    return queue.tasks.filter(task => task.status === 'running').length >= deps.maxWorkers();
  }

  async function pump() {
    if (persistenceBlocked || deps.canPump?.() === false) { deps.wake?.(null); return; }
    try {
      for (let run of await load()) {
        if (deps.canPump?.() === false) break;
        if (terminal(run.queue)) { await beginPrimeReview(run); continue; }
        if (!await scopeCurrent(run)) {
          if (run.queue.status === 'running') await replace({
            ...run, queue: controlInstantQueue(run.queue, 'pause'),
            message: 'This chat, project, or profile changed. No further work was dispatched.'
          });
          continue;
        }
        run = await reconcile(run);
        const modelWait = 'Waiting for ChatGPT’s model list to finish refreshing.';
        if (run.queue.status === 'running' && deps.modelPending?.()) {
          if (run.message !== modelWait) await replace({ ...run, message: modelWait });
          continue;
        }
        if (run.message === modelWait) {
          run = { ...run, message: undefined };
          await replace(run);
        }
        run = await beginTaskReview(run);
        if (terminal(run.queue)) { await beginPrimeReview(run); continue; }
        if (deps.maxWorkers() < 1) {
          if (run.queue.status === 'running') await replace({
            ...run, queue: controlInstantQueue(run.queue, 'pause'),
            message: 'Instant workers are unavailable with the current settings.'
          });
          continue;
        }
        if (run.waitForSlot !== undefined && waitingEpoch.get(run.queue.runId) === capacityEpoch) continue;
        while (!stopRequests.has(run.queue.runId) && deps.canPump?.() !== false && !atLiveLimit(run.queue)) {
          const claimed = claimInstantTask(run.queue, now(), randomUUID());
          if (!claimed) break;
          const task = claimed.task;
          const job = jobFor(run, task);
          const prior = run, admissionEpoch = capacityEpoch;
          run = { ...run, queue: claimed.queue, waitForSlot: undefined, message: undefined };
          await replace(run); // Claim is durable before dispatch; an ambiguous claim is never replayed.
          if (stopRequests.has(run.queue.runId) || deps.canPump?.() === false) {
            // The broker was not called. This is the one boundary where non-delivery is certain.
            await replace(prior);
            break;
          }
          if (deps.modelPending?.()) {
            // The broker has not been called, so this claim can safely return to pending.
            await replace({ ...prior, message: modelWait });
            break;
          }
          try {
            if (deps.workerModel(run.model) !== run.model) throw new Error('The selected Instant worker model is no longer available.');
            const runId = run.queue.runId;
            if (task.attempt && !job.correction?.priorRef) throw new Error('Original worker allocation missing. Correction was not sent.');
            const ref = await deps.dispatch(job, () => !stopRequests.has(runId));
            waitingEpoch.delete(run.queue.runId);
            run = { ...run, refs: { ...run.refs, [job.assignmentId]: ref } };
          } catch (error) {
            if (deps.isCapacityError?.(error)) {
              // This class is emitted only before any broker staging, never for a provider refusal.
              // Wait for an actual capacity or completion notification, not a periodic recheck.
              waitingEpoch.set(prior.queue.runId, admissionEpoch);
              await replace({ ...prior, waitForSlot: 0, message: 'Waiting for an available worker slot.' });
              break;
            }
            run = { ...run, queue: blockInstantTask(run.queue, job.assignmentId, errorNote(error)) };
          }
          await replace(run);
        }
      }
    } finally { await armWake(); }
  }
  async function armWake() {
    if (!deps.wake) return;
    if (persistenceBlocked || deps.canPump?.() === false) { deps.wake(null); return; }
    let at = Number.POSITIVE_INFINITY;
    for (const run of runs ?? []) {
      const wake = atLiveLimit(run.queue) ? null : nextInstantWakeAt(run.queue);
      // A scheduled start may have crossed its deadline while another run was reconciling.
      // Zero is immediate work, kicked by the caller or broker event, not a timer retry.
      if (wake !== null && !stopRequests.has(run.queue.runId)) {
        // Only a user-selected start time arms a timer. Capacity waits and running workers
        // are resumed by real events, never by polling or an overdue timer.
        if (wake > 0 && run.waitForSlot === undefined) at = Math.min(at, wake);
      }
    }
    deps.wake(Number.isFinite(at) ? at : null);
  }

  return {
    async draft(raw: InstantDraftRequest): Promise<InstantComposerReply> {
      const request = instantDraftRequestSchema.parse(raw);
      const concurrency = request.concurrency ?? deps.maxWorkers();
      ensureWorkerCount(concurrency);
      if (drafting || reviewing) throw new Error('The Instant prime is already working.');
      const workerModel = deps.workerModel();
      if (!workerModel) throw new Error('No verified Instant model is available. Refresh ChatGPT’s model list first.');
      drafting = true;
      try {
        const pin = { projectId: request.projectId, profileId: profileId() };
        let scope: DraftScope = { ...pin, sessionId: null, conversationId: null };
        if (request.sessionId !== null) {
          const current = await deps.session(request.sessionId);
          if (!current || current.projectId !== pin.projectId || profileId() !== pin.profileId) {
            throw new Error('Open an existing ChatGPT chat before using /instant.');
          }
          scope = { ...pin, sessionId: request.sessionId, conversationId: current.conversationId };
        }
        if (profileId() !== pin.profileId) throw new Error('The active profile changed before planning.');
        const candidate = await deps.draftPlan(request.idea, concurrency, workerModel);
        const nonPlan = instantNonPlanSchema.safeParse(candidate);
        const plan = nonPlan.success ? null : instantPlanSchema.parse(candidate);
        if (profileId() !== pin.profileId || (scope.sessionId !== null && !await scopeCurrent(scope))) {
          throw new Error('The chat changed during planning. Generate a new plan.');
        }
        for (const [key, draft] of drafts) {
          const sameComposer = draft.sessionId === scope.sessionId &&
            (scope.sessionId !== null || (draft.projectId === pin.projectId && draft.profileId === pin.profileId));
          if (sameComposer || now() - draft.createdAt > DRAFT_TTL) drafts.delete(key);
        }
        if (nonPlan.success) return nonPlan.data;
        if (!plan) throw new Error('No valid Instant plan; nothing was queued.');
        if (drafts.size >= MAX_RUNS) {
          const oldest = drafts.keys().next();
          if (!oldest.done) drafts.delete(oldest.value);
        }
        const planId = randomUUID();
        drafts.set(planId, { ...scope, plan, planId, createdAt: now(), model: workerModel, concurrency, idea: request.idea });
        return { planId, tasks: structuredClone(plan.tasks), workerModel };
      } finally {
        drafting = false;
        if (reviewDeferredForDraft) {
          reviewDeferredForDraft = false;
          deps.primeIdle?.();
        }
      }
    },
    async start(raw: InstantStartRequest): Promise<InstantView> {
      const request = instantStartRequestSchema.parse(raw);
      ensureWorkerCount(request.concurrency);
      if (request.notBefore !== undefined && request.notBefore > now() + MAX_WAIT) throw new Error('Schedule Instant Mode within the next 24 hours.');
      const draft = drafts.get(request.planId);
      if (!draft || now() - draft.createdAt > DRAFT_TTL) throw new Error('This plan expired. Generate it again.');
      if (draft.concurrency !== request.concurrency) throw new Error('Generate a new plan for the changed worker count.');
      const stillCurrent = () => drafts.get(request.planId) === draft && now() - draft.createdAt <= DRAFT_TTL &&
        profileId() === draft.profileId && request.concurrency <= deps.maxWorkers() &&
        deps.workerModel(draft.model) === draft.model && deps.canPump?.() !== false;
      if (!stillCurrent()) throw new Error('The Instant model, profile or plan changed. Generate a new plan.');
      if (opening.has(request.planId)) throw new Error('This Instant plan is already starting.');
      // The chat is created only after approval. Keep the provider wait outside
      // the queue lock so it cannot suspend unrelated Pause and Cancel actions.
      opening.add(request.planId);
      try {
        if (draft.sessionId === null) {
          await serial(async () => {
            const active = (await load()).filter(run => !terminal(run.queue));
            if (active.length + opening.size > MAX_RUNS) throw new Error('Too many active Instant runs.');
            if (!stillCurrent()) throw new Error('The Instant model, profile or plan changed. Generate a new plan.');
          });
        }
        const target = draft.sessionId === null
          ? await deps.openChat?.({ ...draft, tasks: structuredClone(draft.plan.tasks) }, stillCurrent)
          : draft;
        if (!target) throw new Error('Instant Mode could not start this new chat.');
        return await serial(async () => {
          const { sessionId, conversationId } = target;
          const scope = { sessionId, conversationId, projectId: draft.projectId, profileId: draft.profileId };
          const current = await load();
          if (profileId() !== scope.profileId || !await scopeCurrent(scope)) {
            if (draft.sessionId === null && profileId() === scope.profileId) {
              throw new Error('The new chat could not be verified. No workers were started.');
            }
            throw new Error('This chat changed. Generate a new Instant plan.');
          }
          // Planning may have superseded the draft while the chat was being checked.
          if (drafts.get(request.planId) !== draft || now() - draft.createdAt > DRAFT_TTL) {
            throw new Error('This plan expired. Generate it again.');
          }
          ensureWorkerCount(request.concurrency);
          if (deps.workerModel(draft.model) !== draft.model || deps.canPump?.() === false) throw new Error('The Instant model or app state changed. Generate a new plan.');
          if (current.some(run => run.sessionId === sessionId && !terminal(run.queue))) {
            throw new Error('Finish or cancel this chat’s existing Instant run first.');
          }
          const retained = current;
          const active = retained.filter(run => !terminal(run.queue));
          if (active.length >= MAX_RUNS) throw new Error('Too many active Instant runs.');
          const historySlots = MAX_RUNS - 1 - active.length;
          const past = historySlots ? retained.filter(run => terminal(run.queue)).slice(-historySlots) : [];
          const queue = controlInstantQueue(createInstantQueue(draft.plan, request.concurrency, randomUUID(), request.notBefore ?? 0, !!deps.reviewTask), 'approve');
          const run = { ...scope, createdAt: now(), updatedAt: now(), model: draft.model, queue, refs: {}, primeReview: { state: 'queued' as const } };
          try { await save([...active, ...past, run]); }
          catch (error) {
            // A Start that failed its durable write was never authorized to execute in this app.
            // Supersede any retained retry of that Start with the prior snapshot.
            try { await save(current); } catch { /* the safe snapshot is now the retry generation */ }
            throw error;
          }
          drafts.delete(request.planId);
          await armWake();
          return view(run);
        });
      } finally { opening.delete(request.planId); }
    },
    history(sessionId: string): Promise<InstantView[]> {
      return serial(async () => {
        const profile = profileId();
        const snapshot = await load();
        const current = await deps.session(sessionId).catch(() => null);
        if (!current || profileId() !== profile) return [];
        return snapshot.filter(run => run.sessionId === sessionId && run.profileId === profile &&
          run.conversationId === current.conversationId && run.projectId === current.projectId)
          .map(view);
      });
    },
    status(sessionId: string): Promise<InstantView | null> {
      return serial(async () => {
        const run = [...await load()].reverse().find(candidate => candidate.sessionId === sessionId && candidate.profileId === profileId());
        if (!run) return null;
        return await scopeCurrent(run) ? view(run) : terminal(run.queue) ? null : staleView(run);
      });
    },
    async control(raw: InstantControlRequest): Promise<InstantView> {
      const request = instantControlRequestSchema.parse(raw);
      const stop = request.action === 'pause' || request.action === 'cancel';
      if (stop) stopRequests.set(request.runId, (stopRequests.get(request.runId) ?? 0) + 1);
      if (stop && reviewing?.runId === request.runId && (request.action === 'cancel' || !reviewing.dispatchId)) reviewing.cancel.abort();
      try {
        return await serial(async () => {
          const run = (await load()).find(candidate => candidate.queue.runId === request.runId && candidate.profileId === profileId());
          if (!run) throw new Error('Instant run not found.');
          let queue: InstantQueue;
          if (request.action === 'accept-result' || request.action === 'reject-result') {
            if (run.queue.primeReviewed && !run.queue.tasks.some(t => t.dispatchId === request.dispatchId && t.reviewState === 'manual'))
              throw new Error('This task is not awaiting manual inspection.');
            if (!request.dispatchId || !run.queue.tasks.some(task => task.dispatchId === request.dispatchId && task.status === 'review'))
              throw new Error('This task is not awaiting review.');
            if (!await scopeCurrent(run)) throw new Error('The original chat or project changed.');
            const accepted = request.action === 'accept-result';
            const task = run.queue.tasks.find(item => item.dispatchId === request.dispatchId)!;
            if (accepted && task.resultFormat === 'json-object' && task.report && checkInstantTextResult(jobFor(run, task), task.report) === false) {
              throw new Error('This result failed the required format check and cannot be accepted.');
            }
            queue = reviewInstantTask(run.queue, request.dispatchId, accepted, accepted ? 'Accepted by the user.' : 'Rejected by the user.', 0, now());
          } else {
            if (request.action === 'resume') {
              if (!await scopeCurrent(run)) throw new Error('The original chat or project changed.');
              ensureWorkerCount(Math.min(run.queue.maxWorkers, deps.maxWorkers()));
            }
            queue = controlInstantQueue(run.queue, request.action);
          }
          if (request.action === 'resume' || request.action === 'cancel') waitingEpoch.delete(run.queue.runId);
          const next: Run = { ...run, queue, message: undefined };
          await replace(next);
          if (request.action === 'cancel') {
            for (const task of run.queue.tasks) {
              if (task.status !== 'running' || !task.dispatchId) continue;
              const job = jobFor(run, task);
              const ref = run.refs[task.dispatchId] ?? deps.recover?.(job);
              if (ref) {
                try { await deps.cancel(job, ref); }
                catch { next.message = 'Queued work is cancelled. Stopping an in-flight worker could not be confirmed.'; }
              }
            }
            if (next.message) await replace(next);
          }
          await armWake();
          return await scopeCurrent(next) ? view(next) : staleView(next);
        });
      } finally {
        if (stop) {
          const count = (stopRequests.get(request.runId) ?? 1) - 1;
          if (count) stopRequests.set(request.runId, count); else stopRequests.delete(request.runId);
        }
      }
    },
    canAuthorize(assignmentId: string, allocationRunId: string, workerId: string, phase: 'redeem' | 'send'): Promise<boolean> {
      return serial(async () => {
        if (persistenceBlocked || deps.canPump?.() === false || deps.maxWorkers() < 1) return false;
        const run = (await load()).find(candidate => candidate.queue.tasks.some(task => task.dispatchId === assignmentId));
        if (!run || run.queue.status !== 'running' || run.sendPermits?.includes(assignmentId) ||
            stopRequests.has(run.queue.runId) || !await scopeCurrent(run)) return false;
        const task = run.queue.tasks.find(item => item.dispatchId === assignmentId);
        if (!task || task.status !== 'running') return false;
        const recovered = deps.recover?.(jobFor(run, task));
        const ref = run.refs[assignmentId] ?? recovered;
        if (deps.recover && (!recovered || recovered.runId !== allocationRunId || recovered.workerId !== workerId)) return false;
        const current = () => deps.canPump?.() !== false && deps.maxWorkers() > 0 &&
          !stopRequests.has(run.queue.runId) && deps.workerModel(run.model) === run.model;
        if (!ref || ref.runId !== allocationRunId || ref.workerId !== workerId || !current()) return false;
        if (phase === 'redeem') return true;
        // A durable, single-use permit is the irreversible send boundary. If the receipt is
        // lost, the page must not click; the app must not replace the possibly authorized Send.
        await replace({ ...run, sendPermits: [...(run.sendPermits ?? []), assignmentId] });
        return current() && await scopeCurrent(run) && current();
      }).catch(() => false);
    },
    capacityReleased(): void { capacityEpoch += 1; },
    tick(): Promise<void> { return serial(pump); }
  };
}
