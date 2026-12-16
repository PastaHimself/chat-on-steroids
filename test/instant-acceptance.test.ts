/**
 * /instant at the planner → queue → worker broker boundary. An isolated app store
 * and fake browser stand in for the desktop and provider. No network or browser.
 */
import { onTestFinished, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import type { InstantTask } from '../src/shared/instant-plan.js';

const ask = vi.hoisted(() => vi.fn());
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
  ask.mockReset().mockResolvedValue(JSON.stringify({ action: 'continue', reply: JSON.stringify({ tasks }) }));

  async function draft(concurrency: number, conversationId = 'c-prime') {
    const { id: sessionId } = await sessions.createSession({ conversationId });
    const plan = await run.draft({ idea, concurrency, sessionId, projectId: null });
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
  return { run, models, requestInstantPump, startInstantRuntime, broker, draft, join, finish, config, dir, durable };
}

it('fans out only after approval, then sends one follow-up when both exact worker reports pass', async () => {
  const { run, requestInstantPump, startInstantRuntime, broker, draft, join, finish } = await setup();
  startInstantRuntime();
  const { plan, sessionId } = await draft(2);
  expect(ask).toHaveBeenCalledOnce();
  expect(ask.mock.calls[0]?.[0]).toContain(idea);
  expect(ask.mock.calls[0]?.[2]).toMatchObject({
    model: 'gpt-6', reasoningEffort: 'high', lifetime: 'temporary-planner', exactModel: true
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
  await eventually(async () => expect(await statuses()).toEqual(['passed', 'passed', 'review']));
  await expect(run.control({ runId, action: 'accept-result', dispatchId: `${runId}:readme` })).rejects.toThrow();
  expect((await run.control({ runId, action: 'accept-result', dispatchId: `${runId}:compare` })).status).toBe('completed');
  expect(broker.pendingWorkerSpawns()).toEqual([]);
  expect(broker.pendingWorkerRevivals()).toEqual([]);
});

it.each([
  ['an assignment mismatch', 'pkg', '{"license":"MIT"}'],
  ['an empty object', 'readme', '{}'],
  ['a refusal', 'readme', '{"error":"Cannot read README.md"}']
])('with one worker, %s cannot release another task', async (_label, id, result) => {
  const { run, broker, draft, join, finish } = await setup();
  const { plan, sessionId } = await draft(1);
  const { runId } = await run.start({ planId: plan.planId, concurrency: 1 });
  await run.tick();
  expect(broker.pendingWorkerSpawns()).toHaveLength(1);
  finish(join(tasks[0].task), `${runId}:${id}`, result);
  await run.tick();
  expect((await run.status(sessionId))?.status).toBe('blocked');
  await run.tick();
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
  expect((await run.status(b.sessionId))?.status).toBe('blocked');
  expect((await run.status(a.sessionId))?.tasks[0]?.status).toBe('running');
  finish(workerA, `${first.runId}:readme`, '{"license":"BSD"}');
  await run.tick();
  expect(broker.pendingWorkerSpawns().map(entry => entry.primeConversationId)).toEqual(['source-a']);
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

it('rechecks ordinary chat capacity even if no broker event announces its release', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const { config, run, broker, draft } = await setup();
  const { setWorkingChatsSource } = await import('../src/main/chats-at-once.js');
  const current = config.getConfig();
  await config.saveConfig({ ...current, multiAgent: { ...current.multiAgent, chatsAtOnce: 1 } });
  const active = new Set(['other-chat']);
  setWorkingChatsSource(() => active);
  const { plan, sessionId } = await draft(1);
  await run.start({ planId: plan.planId, concurrency: 1 });
  await run.tick();
  expect((await run.status(sessionId))?.tasks[0]?.status).toBe('pending');
  active.clear(); // The normal chat finished, without an agent event or an explicit tick.
  await vi.advanceTimersByTimeAsync(29_999);
  expect(broker.pendingWorkerSpawns()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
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
  const { run, identity, runId, broker, join, finish } = await pendingAssignment();
  await run.control({ runId, action: 'pause' });
  expect(await run.canAuthorize(...identity, 'send')).toBe(true);
  finish(join(tasks[0].task), identity[0], '{"license":"BSD"}');
  await run.tick();
  expect(broker.pendingWorkerSpawns()).toEqual([]);
  await run.control({ runId, action: 'resume' });
  await run.tick();
  expect(broker.pendingWorkerSpawns().map(entry => entry.task)).toEqual([expect.stringContaining(tasks[1].task)]);
});
