import type { InstantComposerReply, InstantDraftView } from '../src/main/instant-controller.js';
import { expect, it, vi } from 'vitest';
import { createInstantController, type InstantControllerDeps } from '../src/main/instant-controller.js';

function requirePlan(reply: InstantComposerReply): InstantDraftView {
  if (!('planId' in reply)) throw new Error('Expected a task plan');
  return reply;
}

const task = { id: 'one', task: 'Report the version.', verify: 'Cite its manifest.', dependsOn: [] };
const scope = { sessionId: 'session', projectId: null };

function harness(initial: unknown = null) {
  let stored: unknown = structuredClone(initial);
  let profile = 'approved';
  let model: string | null = 'gpt-6';
  const review = vi.fn<NonNullable<InstantControllerDeps['reviewPrime']>>();
  const plan = vi.fn<InstantControllerDeps['draftPlan']>().mockResolvedValue({ tasks: [task] });
  const deps: InstantControllerDeps = {
    load: async () => structuredClone(stored),
    save: async next => { stored = structuredClone(next); },
    session: async sessionId => sessionId === scope.sessionId ? { conversationId: 'chat-one', projectId: null } : null,
    profileId: () => profile,
    draftPlan: plan,
    maxWorkers: () => 2,
    workerModel: () => model,
    dispatch: async () => ({ workerId: 'worker-one', runId: 'allocation-one' }),
    outcome: () => ({ status: 'done', result: 'Reported version 3.' }),
    cancel: async () => {},
    reviewPrime: review
  };
  return { run: createInstantController(deps), review, plan, snapshot: () => structuredClone(stored),
    changeProfile: () => { profile = 'other'; }, loseModel: () => { model = null; } };
}

async function reachReview(run: ReturnType<typeof createInstantController>) {
  const { planId } = requirePlan(await run.draft({ ...scope, idea: 'Check the version.', concurrency: 2 }));
  const { runId } = await run.start({ planId, concurrency: 2 });
  await run.tick();
  await run.tick();
  return { runId, dispatchId: `${runId}:one` };
}

it('uses the pinned Instant prime once after human acceptance, without blocking queue status', async () => {
  const { run, review, plan } = harness();
  let deliver!: (value: string) => void;
  review.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
  const reviewTarget = await reachReview(run);
  expect(plan).toHaveBeenCalledWith('Check the version.', 2, 'gpt-6');
  expect(await run.status(scope.sessionId)).toMatchObject({ status: 'running', tasks: [{ status: 'review' }] });
  expect(review).not.toHaveBeenCalled();
  await run.control({ ...reviewTarget, action: 'accept-result' });
  await Promise.all([run.tick(), run.tick()]);
  expect(await run.status(scope.sessionId)).toMatchObject({ status: 'completed', primeReviewState: 'submitted' });
  expect(review).toHaveBeenCalledExactlyOnceWith(
    [{ id: task.id, task: task.task, verify: task.verify,
      report: 'Reported version 3.', note: 'Accepted by the user.' }], 'gpt-6', expect.any(AbortSignal), 'approved'
  );
  await expect(run.draft({ ...scope, idea: 'Do not start a second prime.', concurrency: 2 })).rejects.toThrow('already working');
  deliver('One worker reported version 3.');
  await vi.waitFor(async () => expect(await run.status(scope.sessionId)).toMatchObject({
    status: 'completed', primeReviewState: 'complete', primeSummary: 'One worker reported version 3.'
  }));
  await run.tick();
  expect(review).toHaveBeenCalledOnce();
});

it('does not request a second summary after recovery loses its observer', async () => {
  const original = harness();
  let deliver!: (value: string) => void;
  original.review.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
  await original.run.control({ ...await reachReview(original.run), action: 'accept-result' });
  await original.run.tick();
  const recovered = harness(original.snapshot());
  await recovered.run.tick();
  expect(await recovered.run.status(scope.sessionId)).toMatchObject({ status: 'completed', primeReviewState: 'unavailable' });
  expect(recovered.review).not.toHaveBeenCalled();
  deliver('Response before restart.');
  await vi.waitFor(async () => expect(await original.run.status(scope.sessionId)).toMatchObject({ primeReviewState: 'complete' }));
});

it('does not start a review for a changed profile, a missing exact model, or rejected work', async () => {
  for (const loss of ['profile', 'model', 'rejected'] as const) {
    const { run, review, changeProfile, loseModel } = harness();
    const reviewed = await reachReview(run);
    await run.control({ ...reviewed, action: loss === 'rejected' ? 'reject-result' : 'accept-result' });
    if (loss === 'profile') changeProfile();
    if (loss === 'model') loseModel();
    await run.tick();
    expect(review).not.toHaveBeenCalled();
  }
});
