import { expect, it, vi } from 'vitest';
import { createInstantController, type InstantControllerDeps, type InstantTaskVerdict } from '../src/main/instant-controller.js';
import type { InstantTask } from '../src/shared/instant-plan.js';
import type { InstantWorkerJob } from '../src/main/instant-worker.js';

const task = (id: string, dependsOn: string[] = []): InstantTask =>
  ({ id, task: 'Give an example for ' + id, verify: 'Example must contain a named object.', dependsOn, readOnly: true });
const reason = 'The report identifies the object and explains the example.';
const scope = { sessionId: 's', projectId: null };
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function fixture(tasks: InstantTask[], initial: unknown = null) {
  let disk = structuredClone(initial), chat = 'c', unavailable = false, modelPending = false;
  let models = ['gpt-6'];
  let onSave: (data: unknown) => void = () => {};
  const jobs: InstantWorkerJob[] = [], wake = vi.fn(), reviewTask = vi.fn<NonNullable<InstantControllerDeps['reviewTask']>>();
  const reviewPrime = vi.fn<NonNullable<InstantControllerDeps['reviewPrime']>>().mockResolvedValue('Combined answer.');
  const attempts = vi.fn();
  const outcomes = new Map<string, ReturnType<InstantControllerDeps['outcome']>>();
  const format = vi.fn<NonNullable<InstantControllerDeps['check']>>().mockResolvedValue(null);
  const c = createInstantController({
    load: async () => structuredClone(disk), save: async data => { disk = structuredClone(data); onSave(data); },
    session: async id => id === scope.sessionId ? {conversationId: chat, projectId: null} : id === 'other' ? {conversationId: 'other-chat', projectId:null} : null,
    draftPlan: async () => ({tasks}), workerModel: requested => modelPending ? null : requested ? (models.includes(requested) ? requested : null) : models[0] ?? null,
    modelPending: () => modelPending, maxWorkers: () => 2,
    dispatch: async job => {
      attempts();
      if (unavailable) throw Error('capacity');
      jobs.push(job); return {runId: 'a' + jobs.length, workerId: 'w' + jobs.length};
    },
    isCapacityError: e => e instanceof Error && e.message === 'capacity',
    outcome: job => outcomes.get(job.assignmentId) ?? {status: 'running'}, cancel: async () => {},
    check: format, reviewTask, reviewPrime, wake
  });
  const start = async (sessionId = scope.sessionId) => {
    const d = await c.draft({...scope, sessionId, idea: 'I want examples', concurrency:2});
    if (!('planId' in d)) throw Error('missing plan');
    const run = await c.start({planId:d.planId, concurrency:2}); await c.tick(); return run;
  };
  const drain = async () => { await c.tick(); await flush(); await c.tick(); await flush(); };
  const finish = (job: InstantWorkerJob, txt = 'The example is a red bicycle.') => {
    outcomes.set(job.assignmentId, {status:'done', result:txt});
  };
  return { c, start, drain, jobs, finish, reviewTask, reviewPrime, wake, attempts, format, outcomes, disk: () => structuredClone(disk),
    setChat: (v:string) => { chat=v; }, setModels: (v:string[]) => { models=v; }, setModelPending: (v:boolean) => { modelPending=v; },
    onSave: (fn:(data:unknown)=>void) => { onSave=fn; },
    capacity: (v:boolean) => { unavailable=v; } };
}

it('waits for an in-progress model refresh and resumes review and dispatch on its completion event', async () => {
  const x = fixture([task('A'), task('B',['A'])]);
  x.reviewTask.mockResolvedValue({decision:'accept', reason});
  await x.start();
  x.setModelPending(true);
  x.finish(x.jobs[0]!);
  await x.drain();
  expect(x.reviewTask).not.toHaveBeenCalled();
  expect((await x.c.status('s'))?.tasks[0]).toMatchObject({status:'review'});
  expect((await x.c.status('s'))?.message).toContain('model list');
  expect(x.jobs).toHaveLength(1);
  x.setModelPending(false);
  await x.drain();
  expect(x.reviewTask).toHaveBeenCalledOnce();
  expect(x.jobs.map(job => job.task.id)).toEqual(['A', 'B']);
  expect((await x.c.status('s'))?.message).toBeUndefined();
});

it('returns a claimed task to pending when refresh starts before broker admission', async () => {
  const x = fixture([task('A'), task('B',['A'])]);
  x.reviewTask.mockResolvedValue({decision:'accept', reason});
  await x.start();
  x.onSave(data => {
    const saved = data as { runs: Array<{ queue: { tasks: Array<{id:string; status:string}> } }> };
    if (saved.runs[0]?.queue.tasks.some(t => t.id === 'B' && t.status === 'running')) x.setModelPending(true);
  });
  x.finish(x.jobs[0]!);
  await x.drain();
  expect(x.jobs.map(job => job.task.id)).toEqual(['A']);
  expect((await x.c.status('s'))?.tasks[1]?.status).toBe('pending');
  x.onSave(() => {});
  x.setModelPending(false);
  await x.drain();
  expect(x.jobs.map(job => job.task.id)).toEqual(['A','B']);
});

it('waits for discovery before final synthesis instead of making it unavailable', async () => {
  const x = fixture([task('A')]);
  x.reviewTask.mockResolvedValue({decision:'accept', reason});
  await x.start();
  x.onSave(data => {
    const saved = data as { runs: Array<{ queue: { status:string } }> };
    if (saved.runs[0]?.queue.status === 'completed') x.setModelPending(true);
  });
  x.finish(x.jobs[0]!);
  await x.drain();
  expect(x.reviewPrime).not.toHaveBeenCalled();
  expect((await x.c.status('s'))?.primeReviewState).toBe('queued');
  x.onSave(() => {});
  x.setModelPending(false);
  await x.drain();
  expect(x.reviewPrime).toHaveBeenCalledOnce();
  expect((await x.c.status('s'))?.primeReviewState).toBe('complete');
});

it('defers reserved final synthesis when discovery starts before the request is sent', async () => {
  const x = fixture([task('A')]);
  x.reviewTask.mockResolvedValue({decision:'accept', reason});
  await x.start();
  x.onSave(data => {
    const saved = data as { runs: Array<{ primeReview?: {state:string} }> };
    if (saved.runs[0]?.primeReview?.state === 'submitted') x.setModelPending(true);
  });
  x.finish(x.jobs[0]!);
  await x.drain();
  expect(x.reviewPrime).not.toHaveBeenCalled();
  expect((await x.c.status('s'))?.primeReviewState).toBe('queued');
  x.onSave(() => {});
  x.setModelPending(false);
  await x.drain();
  expect(x.reviewPrime).toHaveBeenCalledOnce();
  expect((await x.c.status('s'))?.primeReviewState).toBe('complete');
});

it('does not repeat final synthesis already sent when discovery begins', async () => {
  const x = fixture([task('A')]);
  let answer!: (value:string)=>void;
  x.reviewTask.mockResolvedValue({decision:'accept', reason});
  x.reviewPrime.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  await x.start();
  x.finish(x.jobs[0]!);
  await x.drain();
  expect(x.reviewPrime).toHaveBeenCalledOnce();
  x.setModelPending(true);
  answer('Combined answer.');
  await x.drain();
  x.setModelPending(false);
  await x.drain();
  expect(x.reviewPrime).toHaveBeenCalledOnce();
  expect((await x.c.status('s'))?.primeReviewState).toBe('unavailable');
});

it('keeps the approved model when catalog order changes and never substitutes another model', async () => {
  const x = fixture([task('A'), task('B',['A'])]);
  x.reviewTask.mockResolvedValue({decision:'accept', reason});
  const draft = await x.c.draft({...scope, idea:'I want examples', concurrency:2});
  if (!('planId' in draft)) throw Error('missing plan');
  x.setModels(['other', 'gpt-6']);
  await x.c.start({planId:draft.planId, concurrency:2});
  await x.c.tick();
  expect(x.jobs[0]?.model).toBe('gpt-6');
  x.finish(x.jobs[0]!);
  await x.drain();
  expect(x.jobs[1]?.model).toBe('gpt-6');
  x.setModels(['other']);
  x.finish(x.jobs[1]!);
  await x.drain();
  expect(x.reviewTask).toHaveBeenCalledTimes(1);
  expect((await x.c.status('s'))?.tasks[1]).toMatchObject({status:'review', reviewState:'manual'});
});

it('waits for one Prime verdict, not completion text or polling, before unlocking a dependent', async () => {
  const x = fixture([task('A'), task('B',['A'])]);
  let decide!: (v:InstantTaskVerdict) => void;
  x.reviewTask.mockImplementation(() => new Promise(r => { decide = r; }));
  const r = await x.start(); x.finish(x.jobs[0]!);
  await Promise.all([x.c.tick(), x.c.tick()]); await flush();
  expect(x.jobs.map(j=>j.task.id)).toEqual(['A']);
  expect(x.reviewTask).toHaveBeenCalledOnce();
  await expect(x.c.control({runId:r.runId,action:'accept-result',dispatchId:x.jobs[0]!.assignmentId})).rejects.toThrow();
  decide({decision:'accept',reason}); await x.drain();
  expect(x.jobs.map(j=>j.task.id)).toEqual(['A','B']);
  expect(x.jobs[1]!.context).toContain('red bicycle');
  expect(x.wake.mock.calls.every(([at]) => at === null)).toBe(true);
});

it('caps corrections at two, creates unique receipts and lets independent work finish', async () => {
  const x = fixture([task('A'),task('B',['A']),task('C')]);
  x.reviewTask.mockImplementation(async ({task:t}) => t.endsWith('C') ? {decision:'accept',reason} :
    {decision:'correct', reason:'Show the missing concrete example.'});
  const r = await x.start();
  x.finish(x.jobs[1]!); await x.drain(); // independent task C
  for (let turn=0;turn<3;turn++){
    const current = x.jobs.filter(j=>j.task.id==='A')[turn]!;
    if (turn) expect(current.correction).toMatchObject({attempt:turn,priorReport:'Not enough.',feedback:'Show the missing concrete example.'});
    x.finish(current,'Not enough.'); await x.drain();
  }
  expect(x.jobs.filter(j=>j.task.id==='A').map(j=>j.assignmentId)).toEqual([r.runId+':A',r.runId+'_r1:A',r.runId+'_r2:A']);
  expect((await x.c.status('s'))?.tasks.map(t=>t.status)).toEqual(['blocked','pending','passed']);
  expect((await x.c.status('s'))?.status).toBe('blocked');
  await x.c.tick(); expect(x.jobs).toHaveLength(4);
  const restored = fixture([],x.disk()); await restored.c.tick(); expect(restored.jobs).toHaveLength(0);
});

it('denies automatic acceptance of write claims; manual approval and history require matching scope', async () => {
  const x=fixture([{...task('A'),readOnly:undefined}]);
  x.reviewTask.mockResolvedValue({decision:'accept',reason});
  const r=await x.start(); x.finish(x.jobs[0]!,'I made a change.'); await x.drain();
  expect((await x.c.status('s'))?.tasks[0]).toMatchObject({status:'review',reviewState:'manual',reviewReason:reason});
  await x.c.control({runId:r.runId,dispatchId:x.jobs[0]!.assignmentId,action:'accept-result'});
  await x.start(); expect((await x.c.history('s')).map(v=>v.status)).toEqual(['completed','running']);
  expect((await x.c.status('s'))?.runId).not.toBe(r.runId);
  const restored=fixture([],x.disk()); expect(await restored.c.history('s')).toHaveLength(2);
  restored.setChat('other'); expect(await restored.c.history('s')).toEqual([]);
});

it('persists submitted reviews, ignores stale replies after cancel and never repeats ambiguous sends', async () => {
  const x=fixture([task('A'),task('B',['A'])]); let decide!: (v:InstantTaskVerdict)=>void;
  x.reviewTask.mockImplementation(()=>new Promise(r=>{decide=r;}));
  const r=await x.start(); x.finish(x.jobs[0]!); await x.drain();
  const restored=fixture([],x.disk()); await restored.c.tick();
  expect(restored.jobs).toHaveLength(0); expect(restored.reviewTask).not.toHaveBeenCalled();
  expect((await restored.c.status('s'))?.tasks[0]).toMatchObject({status:'review', reviewState:'manual'});
  expect((await restored.c.status('s'))?.tasks[1]?.status).toBe('pending');
  await x.c.control({runId:r.runId,action:'cancel'}); decide({decision:'accept',reason}); await x.drain();
  expect(x.jobs).toHaveLength(1); expect((await x.c.status('s'))?.status).toBe('cancelled');
});

it('honors failed format checks and pause/send authority; capacity requires an event, never a timer', async () => {
  const x=fixture([{...task('A'),resultFormat:'json-object'}]);
  x.reviewTask.mockResolvedValue({decision:'accept',reason}); x.format.mockResolvedValue(false);
  x.capacity(true); const r=await x.start(); expect(x.jobs).toHaveLength(0); expect(x.wake).not.toHaveBeenCalledWith(expect.any(Number));
  expect(x.attempts).toHaveBeenCalledOnce();
  // A pre-admission repark or unrelated telemetry can notify the pump again at the same occupancy.
  await Promise.all([x.c.tick(), x.c.tick()]); expect(x.attempts).toHaveBeenCalledOnce();
  x.capacity(false); x.c.capacityReleased(); await x.c.tick(); const j=x.jobs[0]!;
  await x.c.control({runId:r.runId,action:'pause'});
  expect(await x.c.canAuthorize(j.assignmentId,'a1','w1','send')).toBe(false);
  await x.c.control({runId:r.runId,action:'resume'});
  expect(await x.c.canAuthorize(j.assignmentId,'a1','w1','send')).toBe(true);
  expect(await x.c.canAuthorize(j.assignmentId,'a1','w1','send')).toBe(false);
  x.finish(j,'{}'); await x.drain(); expect(x.jobs[1]!.correction).toMatchObject({attempt:1,priorRef:{runId:'a1',workerId:'w1'}});
});

it('recovers all 72 distinct send receipts on a full 24-task plan after two corrections each', async () => {
  const x = fixture(Array.from({length:24}, (_,i) => task('a'+i)));
  x.reviewTask.mockImplementation(async ({attempt}) => ({decision: attempt < 2 ? 'correct' : 'accept', reason}));
  await x.start();
  for(let n=0;n<72;n++){
    const job = x.jobs[n]!;
    expect(await x.c.canAuthorize(job.assignmentId,'a'+(n+1),'w'+(n+1),'send')).toBe(true);
    x.finish(job); await x.drain();
  }
  expect(new Set(x.jobs.map(j=>j.assignmentId)).size).toBe(72);
  const reopened = fixture([], x.disk());
  expect((await reopened.c.status('s'))?.status).toBe('completed');
  await reopened.c.tick(); expect(reopened.jobs).toEqual([]);
});

it('does not send a new Prime turn after pause wins the format-check race', async () => {
  const x=fixture([task('A')]); let checked!: (v:boolean|null)=>void;
  x.format.mockImplementationOnce(()=>new Promise(r=>{checked=r;}));
  x.reviewTask.mockResolvedValue({decision:'accept',reason});
  const run=await x.start(); x.finish(x.jobs[0]!); await x.c.tick(); await flush();
  await x.c.control({runId:run.runId,action:'pause'});
  checked(null); await x.drain();
  expect(x.reviewTask).not.toHaveBeenCalled(); expect((await x.c.status('s'))?.tasks[0]?.status).toBe('review');
  await x.c.control({runId:run.runId,action:'resume'}); await x.drain();
  expect(x.reviewTask).toHaveBeenCalledOnce(); expect((await x.c.status('s'))?.status).toBe('completed');
});

it('defers a reserved review if discovery starts before the Prime request is sent', async () => {
  const x = fixture([task('A'), task('B',['A'])]);
  let checked!: (value:boolean|null)=>void;
  x.format.mockImplementationOnce(() => new Promise(resolve => { checked = resolve; }));
  x.reviewTask.mockResolvedValue({decision:'accept', reason});
  await x.start();
  x.finish(x.jobs[0]!);
  await x.c.tick(); await flush();
  x.setModelPending(true);
  checked(null); await x.drain();
  expect(x.reviewTask).not.toHaveBeenCalled();
  expect((await x.c.status('s'))?.tasks[0]).toMatchObject({status:'review', reviewState:undefined});
  expect(x.jobs).toHaveLength(1);
  x.setModelPending(false);
  await x.drain();
  expect(x.reviewTask).toHaveBeenCalledOnce();
  expect(x.jobs.map(job => job.task.id)).toEqual(['A','B']);
});

it('does not repeat a Prime review already sent when discovery begins', async () => {
  const x = fixture([task('A')]);
  let decide!: (value:InstantTaskVerdict)=>void;
  x.reviewTask.mockImplementationOnce(() => new Promise(resolve => { decide = resolve; }));
  await x.start();
  x.finish(x.jobs[0]!);
  await x.drain();
  expect(x.reviewTask).toHaveBeenCalledOnce();
  x.setModelPending(true);
  decide({decision:'accept', reason});
  await x.drain();
  x.setModelPending(false);
  await x.drain();
  expect(x.reviewTask).toHaveBeenCalledOnce();
  expect((await x.c.status('s'))?.tasks[0]?.status).toBe('blocked');
});

it('retains a settled report on helper failure without approving it or releasing a dependent', async () => {
  const x = fixture([task('A'), task('B',['A'])]);
  x.reviewTask.mockRejectedValue(Error('goal_browser_send_failed'));
  await x.start(); x.finish(x.jobs[0]!);
  await x.drain(); await x.drain();
  expect(x.jobs.map(job=>job.task.id)).toEqual(['A']);
  expect(x.reviewTask).toHaveBeenCalledOnce();
  expect((await x.c.status('s'))?.tasks[0]).toMatchObject({
    status:'review', reviewState:'manual', report:'The example is a red bicycle.'
  });
});

it('does not delay a finished report behind an unrelated chat or send a second synthesis after failure', async () => {
  const x=fixture([task('A')]); x.reviewTask.mockResolvedValue({decision:'accept',reason});
  x.reviewPrime.mockRejectedValue(Error('helper not connected'));
  await x.start('other'); await x.start(); x.finish(x.jobs[1]!);
  await x.drain(); await x.drain();
  expect((await x.c.status('other'))?.tasks[0]?.status).toBe('running');
  expect((await x.c.status('s'))).toMatchObject({status:'completed',primeReviewState:'unavailable',
    tasks:[{status:'passed',report:'The example is a red bicycle.'}]});
  expect(x.reviewPrime).toHaveBeenCalledOnce();
  const recovered=fixture([],x.disk()); await recovered.c.tick(); expect(recovered.reviewPrime).not.toHaveBeenCalled();
});
