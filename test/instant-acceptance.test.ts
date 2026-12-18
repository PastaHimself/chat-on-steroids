import type { InstantComposerReply, InstantDraftView } from '../src/main/instant-controller.js';
/**
 * /instant at the planner → queue → worker broker boundary. An isolated app store
 * and fake browser stand in for the desktop and provider. No network or browser.
 */
import { onTestFinished, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import type { InstantTask } from '../src/shared/instant-plan.js';

function requirePlan(reply: InstantComposerReply): InstantDraftView {
  if (!('planId' in reply)) throw new Error('Expected a task plan');
  return reply;
}

const { ask, openChat } = vi.hoisted(() => ({ ask: vi.fn(), openChat: vi.fn() }));
vi.mock('../src/main/instant-opening.js', () => ({ openInstantChat: openChat }));
vi.mock('../src/main/session/input.js', async original => ({
  ...await original<typeof import('../src/main/session/input.js')>(), requestBrowserDecision: ask
}));
vi.mock('electron', () => ({
  app: { getPath: () => '', getVersion: () => '0.0.0' },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value: string) => Buffer.from(value),
    decryptStringAsync: async (value: Buffer) => ({ result: value.toString(), shouldReEncrypt: false })
  }
}));

const idea = 'Check whether README.md and package.json name the same license. Read only.';
const tasks = [
  { id: 'readme', task: 'Extract the license from README.md.', verify: 'Return the license as JSON.',
    dependsOn: [], resultFormat: 'json-object' },
  { id: 'pkg', task: 'Extract the license from package.json.', verify: 'Return the license as JSON.',
    dependsOn: [], resultFormat: 'json-object' },
  { id: 'compare', task: 'Compare the two licenses.', verify: 'Cite both sources.', dependsOn: ['readme', 'pkg'] }
] satisfies [InstantTask, InstantTask, InstantTask];

const eventually = (check: () => unknown) => vi.waitFor(check, { timeout: 8_000 });

async function setup(previous?: string) {
  // Isolate both the app's singletons and its on-disk state from other cases.
  vi.resetModules();
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected API request'); }));
  const config = await import('../src/main/config.js');
  const durable = await import('../src/main/durable.js');
  const sessions = await import('../src/main/session/store.js');
  const { initSecretsPath } = await import('../src/main/secrets.js');
  const { resetWorkspaces } = await import('../src/main/workspace.js');
  const models = await import('../src/main/chat-models.js');
  const broker = await import('../src/main/agents.js');
  const goal = await import('../src/main/goal.js');
  const { instantController: run, requestInstantPump, startInstantRuntime, stopInstantRuntime } = await import('../src/main/instant-runtime.js');
  const dir = previous ?? await makeTempDir('cos-instant-');
  onTestFinished(async () => {
    stopInstantRuntime();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    broker.resetAgentsForTests();
    models.resetChatModelsForTests();
    goal.resetGoalStateForTests();
    sessions.resetSessionStoreForTests();
    resetWorkspaces();
    await durable.flushDurable();
    durable.resetDurableForTests();
    if (!previous) await removeTempDir(dir);
  });
  config.initConfigPath(dir);
  initSecretsPath(dir);
  durable.initDurableStore(dir);
  sessions.initSessionStore(dir);
  const defaults = config.defaultConfig();
  await config.saveConfig({ ...defaults,
    goal: { ...defaults.goal, helperModel: 'gpt-6', helperReasoning: 'high' },
    multiAgent: { ...defaults.multiAgent, enabled: true, maxWorkers: 2, autoWorktrees: false }
  });
  broker.onSwarmPersistNow(snapshot => durable.writeDurableNow('swarm', snapshot));
  models.requestChatModels(false);
  expect(models.observeChatModels({ nonce: models.pendingChatModelRequest()?.nonce,
    models: [{ id: 'gpt-6', label: 'GPT-6', efforts: ['none', 'high'] }]
  })).toBe(true);
  ask.mockReset().mockImplementation(async (prompt: string) => {
    if (prompt.startsWith('You are the Instant Prime. Review this one worker report')) {
      return JSON.stringify({ decision: 'accept', reason: 'Report addresses the requested check.' });
    }
    if (prompt.startsWith('You are the Instant prime reviewing the finished task plan')) {
      return JSON.stringify({ summary: 'The license comparison is ready.' });
    }
    return JSON.stringify({ action: 'continue', reply: JSON.stringify({ tasks }) });
  });
  openChat.mockReset().mockImplementation(async (opening, current) => {
    if (!current()) throw new Error('The approved Instant plan changed.');
    const conversationId = 'c-new-' + opening.planId;
    const { id: sessionId } = await sessions.createSession({ conversationId });
    if (opening.projectId) await sessions.bindSessionProject(sessionId, opening.projectId);
    return { sessionId, conversationId };
  });

  async function draft(concurrency: number, conversationId = 'c-prime') {
    const { id: sessionId } = await sessions.createSession({ conversationId });
    const plan = requirePlan(await run.draft({ idea, concurrency, sessionId, projectId: null }));
    return { plan, sessionId };
  }
  // Simulate ordinary broker events directly. Send authorization is exercised separately below.
  function join(task: string) {
    const invitation = broker.pendingWorkerSpawns().find(item => item.task.includes(task));
    expect(invitation).toMatchObject({ model: 'gpt-6', reasoningEffort: 'none' });
    if (!invitation) throw new Error('No matching Instant worker invitation');
    const { runId, id } = invitation;
    const conversationId = `chat-${runId}-${id}`;
    expect(broker.bindConversation(id, conversationId, runId)).toBe(true);
    return { conversationId };
  }
  function finish(caller: { conversationId: string }, assignment: string, value: string) {
    const result = [
      `RESULT: INSTANT_DONE ${assignment}`, `CHANGES: ${value}`,
      'VALIDATION: Inspected the named source.', 'BLOCKERS: none'
    ].join('\n');
    expect(broker.finishAgent(caller, result).repeat).toBe(false);
  }
  return { run, models, requestInstantPump, startInstantRuntime, broker, draft, join, finish, config, dir, durable, sessions };
}

it('uses the blank composer to open exactly one new chat only after approval', async () => {
  const { run, sessions, broker, durable } = await setup();
  const plan = requirePlan(await run.draft({ idea, concurrency: 1, sessionId: null, projectId: null }));
  expect(plan.tasks).toEqual(tasks);
  expect(ask).toHaveBeenCalledOnce();
  expect(openChat).not.toHaveBeenCalled();
  await sessions.createSession({ conversationId: 'unrelated-main-chat' });
  const request = { planId: plan.planId, concurrency: 1 };
  await expect(run.start({ ...request, bind: { sessionId: 'wrong-chat', conversationId: 'wrong-chat' } } as never)).rejects.toThrow();
  expect(await durable.readDurable('instant-runs')).toBeNull();
  const started = await run.start(request);
  expect(started).toMatchObject({ projectId: null, status: 'running' });
  expect(openChat).toHaveBeenCalledWith(expect.objectContaining({ planId: plan.planId, idea, model: 'gpt-6', projectId: null }), expect.any(Function));
  await expect(run.start(request)).rejects.toThrow(/expired/i);
  await run.tick();
  expect(broker.pendingWorkerSpawns().map(item => item.primeConversationId)).toEqual(['c-new-' + plan.planId]);
  expect(openChat).toHaveBeenCalledOnce();
});

it('refuses a New Chat scope change and never lets Start supply the project or profile', async () => {
  const { run, sessions, broker, config } = await setup();
  const projectId = crypto.randomUUID();
  const plan = requirePlan(await run.draft({ idea, concurrency: 1, sessionId: null, projectId }));
  const request = { planId: plan.planId, concurrency: 1 };
  await expect(run.start({ ...request, projectId, profileId: 'other' } as never)).rejects.toThrow();
  openChat.mockImplementationOnce(async () => {
    const conversationId = 'wrong-project';
    const { id: sessionId } = await sessions.createSession({ conversationId });
    return { sessionId, conversationId };
  });
  await expect(run.start(request)).rejects.toThrow(/verified/i);
  openChat.mockImplementationOnce(async () => {
    const conversationId = 'right-project-wrong-profile';
    const { id: sessionId } = await sessions.createSession({ conversationId });
    await sessions.bindSessionProject(sessionId, projectId);
    await switchProfile(config);
    return { sessionId, conversationId };
  });
  await expect(run.start(request)).rejects.toThrow(/changed/i);
  await run.tick();
  expect(broker.pendingWorkerSpawns()).toEqual([]);
});

it('keeps the approved project pinned after Start and pauses if the new chat moves before dispatch', async () => {
  const { run, sessions, broker } = await setup();
  const projectId = crypto.randomUUID();
  const { planId } = requirePlan(await run.draft({ idea, concurrency: 1, sessionId: null, projectId }));
  const started = await run.start({ planId, concurrency: 1 });
  expect(started).toMatchObject({ projectId, status: 'running' });
  await sessions.moveSessionProject(started.sessionId, null);
  await run.tick();
  expect(await run.status(started.sessionId)).toMatchObject({ status: 'paused', stale: true, tasks: [] });
  expect(broker.pendingWorkerSpawns()).toEqual([]);
});

it('discards a blank plan if the profile changes during planning', async () => {
  const { run, config, broker } = await setup();
  ask.mockImplementationOnce(async () => {
    await switchProfile(config);
    return JSON.stringify({ action: 'continue', reply: JSON.stringify({ tasks }) });
  });
  await expect(run.draft({ idea, concurrency: 1, sessionId: null, projectId: null })).rejects.toThrow(/changed/i);
  await run.tick();
  expect(broker.pendingWorkerSpawns()).toEqual([]);
});

it('rejects blocked, worker, helper and non-unique chats as opening receipts', async () => {
  const { run, sessions, broker } = await setup();
  const { setChatBlocked } = await import('../src/main/session/blocked-chats.js');
  const { planId } = requirePlan(await run.draft({ idea, concurrency: 1, sessionId: null, projectId: null }));
  for (const kind of ['blocked', 'worker', 'helper', 'duplicate'] as const) {
    const conversationId = kind + '-chat';
    const origin = kind === 'worker' || kind === 'helper'
      ? { kind, fromSessionId: null, agentId: null, task: '' } : null;
    const { id: sessionId } = await sessions.createSession({ conversationId, origin });
    if (kind === 'duplicate') await sessions.createSession({ conversationId });
    if (kind === 'blocked') setChatBlocked(conversationId, true);
    openChat.mockResolvedValueOnce({ sessionId, conversationId });
    await expect(run.start({ planId, concurrency: 1 })).rejects.toThrow(/verified/i);
    expect(await run.status(sessionId)).toBeNull();
  }
  await run.tick();
  expect(broker.pendingWorkerSpawns()).toEqual([]);
});

it('does not retarget a chat-bound draft, replace an active run, or approve an expired blank draft', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { run, draft, broker, sessions } = await setup();
  const { plan, sessionId } = await draft(1);
  const other = await sessions.createSession({ conversationId: 'other-chat' });
  const request = { planId: plan.planId, concurrency: 1 };
  await expect(run.start({ ...request, bind: { sessionId: other.id, conversationId: 'other-chat' } } as never)).rejects.toThrow();
  expect((await run.start(request)).sessionId).toBe(sessionId);
  const next = requirePlan(await run.draft({ idea, concurrency: 1, sessionId, projectId: null }));
  await expect(run.start({ planId: next.planId, concurrency: 1 })).rejects.toThrow(/existing Instant run/i);
  const blank = requirePlan(await run.draft({ idea, concurrency: 1, sessionId: null, projectId: null }));
  vi.setSystemTime(Date.now() + 30 * 60_000 + 1);
  await expect(run.start({ planId: blank.planId, concurrency: 1 })).rejects.toThrow(/expired/i);
  expect(openChat).not.toHaveBeenCalled();
  expect(broker.pendingWorkerSpawns()).toEqual([]);
});

it('fans out only after approval, then sends one follow-up when both exact worker reports pass', async () => {
  const { run, requestInstantPump, startInstantRuntime, broker, draft, join, finish } = await setup();
  startInstantRuntime();
  const { plan, sessionId } = await draft(2);
  expect(ask).toHaveBeenCalledOnce();
  expect(ask.mock.calls[0]?.[0]).toContain(idea);
  expect(ask.mock.calls[0]?.[2]).toMatchObject({
    model: 'gpt-6', reasoningEffort: 'none', lifetime: 'temporary-planner', exactModel: true
  });
  expect(plan.tasks).toEqual(tasks);
  expect(broker.pendingWorkerSpawns()).toEqual([]);
  const { runId } = await run.start({ planId: plan.planId, concurrency: 2 });
  requestInstantPump(); // The IPC Start action, not an external polling loop.
  await eventually(() => expect(broker.pendingWorkerSpawns()).toHaveLength(2));
  const readme = join(tasks[0].task);
  const pkg = join(tasks[1].task);
  expect(broker.instantReaderRestricted(readme.conversationId)).toBe(true);
  expect(broker.instantReaderRestricted(pkg.conversationId)).toBe(true);
  expect(broker.instantReaderRestricted('c-prime')).toBe(false);

  // The second worker finishes first. An ordinary message is not a completion receipt.
  broker.sendMessage(readme, 'prime', 'Done!');
  finish(pkg, `${runId}:pkg`, '{"license":"MIT"}');
  const statuses = async () => (await run.status(sessionId))?.tasks.map(task => task.status);
  await eventually(async () => expect(await statuses()).toEqual(['running', 'passed', 'pending']));
  expect(broker.pendingWorkerSpawns()).toEqual([]);

  // No manual pump here: the broker event itself must schedule the next assignment.
  finish(readme, `${runId}:readme`, '{"license":"Apache-2.0"}');
  await eventually(() => expect(broker.pendingWorkerSpawns()).toHaveLength(1));
  await Promise.all([run.tick(), run.tick()]);
  const ready = broker.pendingWorkerSpawns();
  expect(ready).toHaveLength(1);
  expect(ready[0]?.task).toContain('MIT');
  expect(ready[0]?.task).toContain('Apache-2.0');
  const comparison = join(tasks[2].task);
  expect(broker.instantReaderRestricted(comparison.conversationId)).toBe(false);
  finish(comparison, `${runId}:compare`, 'README.md: Apache-2.0; package.json: MIT. They differ.');
  await eventually(async () => expect((await run.status(sessionId))?.tasks[2]).toMatchObject({ status: 'review', reviewState: 'manual' }));
  await expect(run.control({ runId, action: 'accept-result', dispatchId: `${runId}:readme` })).rejects.toThrow();
  expect((await run.control({ runId, action: 'accept-result', dispatchId: `${runId}:compare` })).status).toBe('completed');
  expect(broker.pendingWorkerSpawns()).toEqual([]);
  expect(broker.pendingWorkerRevivals()).toEqual([]);
});

it('runs a six-task dependency graph through broker events, correction, and final synthesis', async () => {
  const { run, requestInstantPump, startInstantRuntime, broker, draft, join, finish } = await setup();
  const planTasks = [
    { id:'a', task:'Read source A.', verify:'Cite A.', dependsOn:[], readOnly:true },
    { id:'b', task:'Read source B.', verify:'Cite B.', dependsOn:[], readOnly:true },
    { id:'c', task:'Summarize A.', verify:'Cite A.', dependsOn:['a'], readOnly:true },
    { id:'d', task:'Summarize B.', verify:'Cite B.', dependsOn:['b'], readOnly:true },
    { id:'e', task:'Compare both summaries.', verify:'Cite both.', dependsOn:['c','d'], readOnly:true },
    { id:'f', task:'Check the comparison.', verify:'Explain the check.', dependsOn:['e'], readOnly:true }
  ];
  ask.mockImplementation(async (prompt: string) => {
    if (prompt.startsWith('You are the Instant Prime. Review this one worker report')) {
      return JSON.stringify(prompt.includes('needs details')
        ? {decision:'correct', reason:'Add the missing citation.'}
        : {decision:'accept', reason:'The report addresses the check.'});
    }
    if (prompt.startsWith('You are the Instant prime reviewing the finished task plan')) return JSON.stringify({summary:'Comparison checked.'});
    return JSON.stringify({tasks:planTasks});
  });
  startInstantRuntime();
  const {plan, sessionId} = await draft(2);
  const {runId} = await run.start({planId:plan.planId, concurrency:2});
  requestInstantPump(); // The IPC Start action starts the event-driven pump.
  await eventually(() => expect(broker.pendingWorkerSpawns()).toHaveLength(2));
  const a = join(`${runId}:a`), b = join(`${runId}:b`);
  finish(a, `${runId}:a`, 'The answer needs details.');
  await eventually(() => expect(broker.pendingWorkerSpawns().some(w => w.task.includes(`${runId}_r1:a`))).toBe(true));
  finish(b, `${runId}:b`, 'Source B cited.');
  await eventually(() => expect(broker.pendingWorkerSpawns().some(w => w.task.includes(`${runId}:d`))).toBe(true));
  const correction = join(`${runId}_r1:a`), d = join(`${runId}:d`);
  finish(correction, `${runId}_r1:a`, 'Source A cited.');
  finish(d, `${runId}:d`, 'Summary B cited.');
  await eventually(() => expect(broker.pendingWorkerSpawns().some(w => w.task.includes(`${runId}:c`))).toBe(true));
  finish(join(`${runId}:c`), `${runId}:c`, 'Summary A cited.');
  await eventually(() => expect(broker.pendingWorkerSpawns().some(w => w.task.includes(`${runId}:e`))).toBe(true));
  finish(join(`${runId}:e`), `${runId}:e`, 'Both summaries compared.');
  await eventually(() => expect(broker.pendingWorkerSpawns().some(w => w.task.includes(`${runId}:f`))).toBe(true));
  finish(join(`${runId}:f`), `${runId}:f`, 'Comparison checked.');
  await eventually(async () => expect(await run.status(sessionId)).toMatchObject({
    status:'completed', primeReviewState:'complete', primeSummary:'Comparison checked.',
    tasks:expect.arrayContaining([expect.objectContaining({id:'a', status:'passed', attempt:1})])
  }));
  expect(broker.pendingWorkerSpawns()).toEqual([]);
});

it('blocks mismatched evidence without releasing dependents; an independent task can still run', async () => {
  const { run, broker, draft, join, finish, startInstantRuntime } = await setup();
  const { plan, sessionId } = await draft(1);
  const { runId } = await run.start({ planId: plan.planId, concurrency: 1 });
  startInstantRuntime();
  await eventually(() => expect(broker.pendingWorkerSpawns()).toHaveLength(1));
  finish(join(tasks[0].task), `${runId}:pkg`, '{"license":"MIT"}');
  await eventually(async () => expect((await run.status(sessionId))?.tasks[0]?.status).toBe('blocked'));
  await eventually(() => expect(broker.pendingWorkerSpawns()[0]?.task).toContain(tasks[1].task));
  finish(join(tasks[1].task), `${runId}:pkg`, '{"license":"MIT"}');
  await eventually(async () => expect((await run.status(sessionId))?.status).toBe('blocked'));
  expect(ask.mock.calls.filter(([text]) => text.startsWith('You are the Instant Prime. Review this one worker report'))).toHaveLength(1);
  expect(broker.pendingWorkerSpawns()).toEqual([]);
});

it.each(['accept', 'block'] as const)('sends a qualified blocker to Prime and follows its %s verdict', async decision => {
  const { run, requestInstantPump, startInstantRuntime, broker, draft, join } = await setup();
  const planned = [
    {id:'a', task:'Inspect the source.', verify:'Cite the source.', dependsOn:[], readOnly:true},
    {id:'b', task:'Summarize the source.', verify:'Use the cited source.', dependsOn:['a'], readOnly:true}
  ];
  ask.mockImplementation(async (prompt:string) => {
    if (prompt.startsWith('You are the Instant Prime. Review this one worker report')) {
      expect(prompt).toContain('actual runtime remains unverified');
      return JSON.stringify({decision, reason:decision === 'accept' ? 'The inspection meets the check.' : 'The required runtime is unverified.'});
    }
    if (prompt.startsWith('You are the Instant prime reviewing the finished task plan')) return JSON.stringify({summary:'Reviewed.'});
    return JSON.stringify({tasks:planned});
  });
  startInstantRuntime();
  const {plan, sessionId} = await draft(1);
  const {runId} = await run.start({planId:plan.planId, concurrency:1});
  requestInstantPump();
  await eventually(() => expect(broker.pendingWorkerSpawns()).toHaveLength(1));
  const worker = join(`${runId}:a`);
  broker.finishAgent(worker, [
    `RESULT: INSTANT_DONE ${runId}:a`, 'CHANGES: Source cited.', 'VALIDATION: Inspected the source.',
    'BLOCKERS: none for the inspection; actual runtime remains unverified.'
  ].join('\n'));
  if (decision === 'accept') {
    await eventually(() => expect(broker.pendingWorkerSpawns().some(w => w.task.includes(`${runId}:b`))).toBe(true));
  } else {
    await eventually(async () => expect((await run.status(sessionId))?.tasks[0]).toMatchObject({status:'blocked', note:expect.stringContaining('runtime')}));
    expect(broker.pendingWorkerSpawns()).toEqual([]);
  }
});

it('gets exactly two bounded, read-only corrections for the same task and then blocks it', async () => {
  const { run, broker, draft, join, finish, startInstantRuntime } = await setup();
  ask.mockResolvedValueOnce(JSON.stringify({ tasks: [tasks[0]] }));
  const { plan, sessionId } = await draft(1);
  const { runId } = await run.start({ planId: plan.planId, concurrency: 1 });
  startInstantRuntime();
  for (const [index, marker] of [`${runId}:readme`, `${runId}_r1:readme`, `${runId}_r2:readme`].entries()) {
    await eventually(() => expect(broker.pendingWorkerSpawns().map(entry => entry.task)).toEqual([expect.stringContaining(marker)]));
    const worker = join(marker);
    expect(broker.instantReaderRestricted(worker.conversationId)).toBe(true);
    finish(worker, marker, '{}');
    if (index < 2) await eventually(async () =>
      expect((await run.status(sessionId))?.tasks[0]?.attempt).toBe(index + 1));
  }
  await eventually(async () => expect(await run.status(sessionId)).toMatchObject({
    status: 'blocked', tasks: [{ status: 'blocked', attempt: 2 }]
  }));
  expect(broker.pendingWorkerSpawns()).toEqual([]);
  expect(broker.pendingWorkerRevivals()).toEqual([]);
});

it('honours the scheduled time and pause, and refuses to substitute an unavailable worker model', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const { run, broker, models, draft } = await setup();
  const { plan, sessionId } = await draft(1);
  const { runId } = await run.start({ planId: plan.planId, concurrency: 1, notBefore: Date.now() + 60_000 });
  await vi.advanceTimersByTimeAsync(59_999);
  await run.tick();
  expect(broker.pendingWorkerSpawns()).toEqual([]);
  await run.control({ runId, action: 'pause' });
  await vi.advanceTimersByTimeAsync(1);
  await run.tick();
  expect(broker.pendingWorkerSpawns()).toEqual([]);
  models.resetChatModelsForTests();
  await run.control({ runId, action: 'resume' });
  await run.tick();
  expect((await run.status(sessionId))?.status).toBe('blocked');
  expect(broker.pendingWorkerSpawns()).toEqual([]);
});

it('delivers one due assignment and none for a cancelled chat at the same time', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const { run, broker, draft } = await setup();
  const a = await draft(1, 'scheduled');
  const b = await draft(1, 'withdrawn');
  const notBefore = Date.now() + 60_000;
  await run.start({ planId: a.plan.planId, concurrency: 1, notBefore });
  const stopped = await run.start({ planId: b.plan.planId, concurrency: 1, notBefore });
  await run.control({ runId: stopped.runId, action: 'cancel' });
  await vi.advanceTimersByTimeAsync(59_999);
  expect(broker.pendingWorkerSpawns()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await eventually(() => expect(broker.pendingWorkerSpawns()).toHaveLength(1));
  expect(broker.pendingWorkerSpawns()[0]?.primeConversationId).toBe('scheduled');
  expect((await run.status(b.sessionId))?.status).toBe('cancelled');
});

it('does not attribute a report to the same worker number in another chat', async () => {
  const { run, broker, draft, join, finish } = await setup();
  const a = await draft(1, 'source-a');
  const b = await draft(1, 'source-b');
  const first = await run.start({ planId: a.plan.planId, concurrency: 1 });
  const second = await run.start({ planId: b.plan.planId, concurrency: 1 });
  await run.tick();
  expect(broker.pendingWorkerSpawns().map(entry => entry.id)).toEqual(['worker-1', 'worker-1']);
  const workerA = join(`${first.runId}:readme`);
  const workerB = join(`${second.runId}:readme`);
  finish(workerB, `${first.runId}:readme`, '{"license":"MIT"}');
  await run.tick();
  expect((await run.status(b.sessionId))?.tasks[0]?.status).toBe('blocked');
  expect((await run.status(a.sessionId))?.tasks[0]?.status).toBe('running');
  finish(workerA, `${first.runId}:readme`, '{"license":"BSD"}');
  await run.tick();
  expect(broker.pendingWorkerSpawns().some(entry => entry.primeConversationId === 'source-b' && entry.task.includes(tasks[2].task))).toBe(false);
  expect((await run.status(a.sessionId))?.tasks[0]?.status).not.toBe('blocked');
});

it('uses the saved Instant maximum for planning and still applies stricter chat limits', async () => {
  const { config, run, sessions } = await setup();
  const current = config.getConfig();
  const multiAgent = { ...current.multiAgent, maxWorkers: 5, instantMaxWorkers: 4 };
  await config.saveConfig({ ...current, multiAgent });
  const { id: sessionId } = await sessions.createSession({ conversationId: 'limit-test' });
  const request = { idea, sessionId, projectId: null };
  await expect(run.draft({ ...request, concurrency: 5 })).rejects.toThrow('worker count');
  await run.draft(request);
  expect(ask.mock.calls[0]?.[0]).toContain('At most 4 Instant workers');
  await config.saveConfig({ ...current, multiAgent: { ...multiAgent, chatsAtOnce: 1 } });
  await expect(run.draft({ ...request, concurrency: 2 })).rejects.toThrow('worker count');
  await run.draft(request);
  expect(ask.mock.calls[1]?.[0]).toContain('At most 1 Instant workers');
});

it('limits Instant workers across chats after approval, without evicting workers or counting regular ones', async () => {
  const { config, run, broker, draft, join, finish } = await setup();
  const a = await draft(2, 'limit-a');
  const b = await draft(1, 'limit-b');
  const first = await run.start({ planId: a.plan.planId, concurrency: 2 });
  await run.start({ planId: b.plan.planId, concurrency: 1 });
  const current = config.getConfig();
  await config.saveConfig({ ...current, multiAgent: { ...current.multiAgent, instantMaxWorkers: 1 } });
  broker.spawn({ caller: { conversationId: 'regular' }, workers: [
    { task: 'Not an Instant assignment.', model: 'gpt-6', reasoning_effort: 'none' }
  ] });
  join('Not an Instant assignment.');
  await run.tick();
  expect(broker.pendingWorkerSpawns().map(entry => entry.primeConversationId)).toEqual(['limit-a']);
  expect(await run.status(b.sessionId)).toMatchObject({ status: 'running', message: expect.stringMatching(/worker slot/i) });
  const worker = join(`${first.runId}:readme`);
  await run.control({ runId: first.runId, action: 'pause' });
  await run.control({ runId: first.runId, action: 'resume' });
  await run.tick();
  expect(broker.pendingWorkerSpawns()).toEqual([]);
  expect((await run.status(a.sessionId))?.tasks.map(task => task.status)).toEqual(['running', 'pending', 'pending']);
  finish(worker, `${first.runId}:readme`, '{"license":"MIT"}');
  await run.control({ runId: first.runId, action: 'pause' });
  run.capacityReleased();
  await run.tick();
  expect(broker.pendingWorkerSpawns().map(entry => entry.primeConversationId)).toEqual(['limit-b']);
});

it('waits for a global worker slot and retries on broker release without a manual tick', async () => {
  const { config, run, startInstantRuntime, broker, draft, join } = await setup();
  const current = config.getConfig();
  await config.saveConfig({ ...current, multiAgent: { ...current.multiAgent, globalMaxWorkers: 1 } });
  broker.spawn({ caller: { conversationId: 'other-prime' }, workers: [
    { task: 'Occupy the last slot.', model: 'gpt-6', reasoning_effort: 'none' }
  ] });
  const unrelated = join('Occupy the last slot.');
  const { plan, sessionId } = await draft(1);
  await run.start({ planId: plan.planId, concurrency: 1 });
  startInstantRuntime();
  await eventually(async () => expect(await run.status(sessionId)).toMatchObject({
    status: 'running', message: expect.stringMatching(/worker slot/i)
  }));
  expect(broker.pendingWorkerSpawns()).toEqual([]);
  broker.finishAgent(unrelated, 'Other work complete.');
  await eventually(() => expect(broker.pendingWorkerSpawns()).toHaveLength(1));
  expect(broker.pendingWorkerSpawns()[0]?.primeConversationId).toBe('c-prime');
  expect((await run.status(sessionId))?.tasks[0]?.status).toBe('running');
});

it('rechecks ordinary chat capacity on a completion event without repeated polling', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const { config, run, broker, draft, startInstantRuntime } = await setup();
  const { noteChatCapacityReleased, setWorkingChatsSource } = await import('../src/main/chats-at-once.js');
  const current = config.getConfig();
  await config.saveConfig({ ...current, multiAgent: { ...current.multiAgent, chatsAtOnce: 1 } });
  const active = new Set(['other-chat']);
  setWorkingChatsSource(() => active);
  const { plan, sessionId } = await draft(1);
  await run.start({ planId: plan.planId, concurrency: 1 });
  startInstantRuntime();
  await run.tick();
  expect((await run.status(sessionId))?.tasks[0]?.status).toBe('pending');
  await vi.advanceTimersByTimeAsync(0);
  active.clear();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(broker.pendingWorkerSpawns()).toEqual([]);
  noteChatCapacityReleased();
  await eventually(() => expect(broker.pendingWorkerSpawns()).toHaveLength(1));
  expect(broker.pendingWorkerSpawns()[0]?.primeConversationId).toBe('c-prime');
});

it('recovers the exact existing worker after losing the receipt write, never a second invitation', async () => {
  const { broker, run, draft, dir, durable } = await setup();
  const { plan, sessionId } = await draft(1);
  const { runId } = await run.start({ planId: plan.planId, concurrency: 1 });
  const write = durable.writeDurableNow;
  const fault = vi.spyOn(durable, 'writeDurableNow').mockImplementation(async (key, value, options) => {
    if (key === 'instant-runs' && broker.pendingWorkerSpawns().length) throw new Error('receipt lost');
    return write(key, value, options);
  });
  try {
    await expect(run.tick()).rejects.toThrow('receipt lost');
  } finally { fault.mockRestore(); }
  await durable.flushDurable();
  const original = broker.pendingWorkerSpawns();
  expect(original).toHaveLength(1);

  // New process-like module graph. Only durable files survive the interrupted tick.
  const after = await setup(dir);
  const snapshot = await after.durable.readDurable<ReturnType<typeof broker.snapshotSwarm>>('swarm');
  after.broker.restoreSwarm(snapshot);
  await after.run.tick();
  expect(after.broker.pendingWorkerSpawns()).toEqual(original);
  expect((await after.run.status(sessionId))?.tasks[0]).toMatchObject({
    status: 'running', workerId: original[0]?.id
  });
  after.finish(after.join(tasks[0].task), `${runId}:readme`, '{"license":"BSD"}');
  await after.run.tick();
  const next = after.broker.pendingWorkerSpawns();
  expect(next).toHaveLength(1);
  expect(next[0]?.task).toContain(tasks[1].task);
});

async function pendingAssignment() {
  const app = await setup();
  const { plan } = await app.draft(1);
  const { runId } = await app.run.start({ planId: plan.planId, concurrency: 1 });
  await app.run.tick();
  const [invitation] = app.broker.pendingWorkerSpawns();
  if (!invitation) throw new Error('Expected an invited worker');
  const identity = [`${runId}:readme`, invitation.runId, invitation.id] as const;
  return { ...app, runId, identity };
}

it('allows a repeated redeem but only one send, including after process recovery', async () => {
  const { run, identity, durable, dir, broker } = await pendingAssignment();
  const [assignment, allocation, worker] = identity;
  expect(await run.canAuthorize(assignment, 'other-family', worker, 'send')).toBe(false);
  expect(await run.canAuthorize(assignment, allocation, 'worker-2', 'send')).toBe(false);
  expect(await run.canAuthorize(...identity, 'redeem')).toBe(true);
  expect(await run.canAuthorize(...identity, 'redeem')).toBe(true);
  expect(await Promise.all([run.canAuthorize(...identity, 'send'), run.canAuthorize(...identity, 'send')]))
    .toEqual([true, false]);
  await durable.flushDurable();

  const after = await setup(dir);
  const snapshot = await after.durable.readDurable<ReturnType<typeof broker.snapshotSwarm>>('swarm');
  after.broker.restoreSwarm(snapshot);
  const saved = await after.durable.readDurable<{ runs: { sendPermits: string[] }[] }>('instant-runs');
  expect(saved?.runs[0]?.sendPermits).toEqual([assignment]);
  expect(await after.run.canAuthorize(...identity, 'redeem')).toBe(false);
  expect(await after.run.canAuthorize(...identity, 'send')).toBe(false);
});

async function switchProfile(config: typeof import('../src/main/config.js')) {
  const current = config.getConfig();
  await config.saveConfig({ ...current, tunnel: { ...current.tunnel, profileId: 'other-profile' } });
  expect(config.getConfig().tunnel.profileId).toBe('other-profile');
}

it.each(['cancel', 'profile change', 'model loss'] as const)('refuses the final send after %s', async cause => {
  const { identity, startInstantRuntime, run, runId, config, models } = await pendingAssignment();
  const { authorizeInstantSend } = await import('../src/main/instant-authority.js');
  expect(await authorizeInstantSend(...identity, 'redeem')).toBe(false); // not registered yet
  startInstantRuntime();
  expect(await authorizeInstantSend(...identity, 'redeem')).toBe(true);
  if (cause === 'cancel') await run.control({ runId, action: 'cancel' });
  if (cause === 'model loss') models.resetChatModelsForTests();
  if (cause === 'profile change') await switchProfile(config);
  expect(await authorizeInstantSend(...identity, 'send')).toBe(false);
  expect(await authorizeInstantSend(...identity, 'redeem')).toBe(false);
});

it('does not grant a send if its one-use permission cannot be saved', async () => {
  const { run, identity, durable } = await pendingAssignment();
  expect(await run.canAuthorize(...identity, 'redeem')).toBe(true);
  const fault = vi.spyOn(durable, 'writeDurableNow').mockRejectedValueOnce(new Error('disk full'));
  try {
    expect(await run.canAuthorize(...identity, 'send')).toBe(false);
    expect(fault).toHaveBeenCalledOnce();
  } finally { fault.mockRestore(); }
  expect(await run.canAuthorize(...identity, 'send')).toBe(false);
});

it.each(['profile change', 'model loss'] as const)('checks again after a %s during the permission write', async cause => {
  const { identity, run, durable, config, models } = await pendingAssignment();
  const write = durable.writeDurableNow;
  const fault = vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (key, value, options) => {
    await write(key, value, options);
    if (cause === 'profile change') await switchProfile(config);
    else models.resetChatModelsForTests();
  });
  try {
    expect(await run.canAuthorize(...identity, 'send')).toBe(false);
    expect(fault).toHaveBeenCalledOnce();
  } finally { fault.mockRestore(); }
  if (cause === 'profile change') expect(config.getConfig().tunnel.profileId).toBe('other-profile');
  const saved = await durable.readDurable<{ runs: { sendPermits: string[] }[] }>('instant-runs');
  expect(saved?.runs[0]?.sendPermits).toEqual([identity[0]]);
});

it('allows a previously admitted worker to finish during pause but queues nothing more until resume', async () => {
  const { run, identity, runId, broker, join, finish, startInstantRuntime } = await pendingAssignment();
  expect(await run.canAuthorize(...identity, 'send')).toBe(true);
  await run.control({ runId, action: 'pause' });
  expect(await run.canAuthorize(...identity, 'send')).toBe(false);
  startInstantRuntime();
  finish(join(tasks[0].task), identity[0], '{"license":"BSD"}');
  await run.tick();
  expect(broker.pendingWorkerSpawns()).toEqual([]);
  await run.control({ runId, action: 'resume' });
  await run.tick();
  await eventually(() => expect(broker.pendingWorkerSpawns().map(entry => entry.task)).toEqual([expect.stringContaining(tasks[1].task)]));
});
