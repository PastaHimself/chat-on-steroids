import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatModelCatalog } from '../src/shared/chat-models.js';
import { makeTempDir, removeTempDir } from './helpers.js';
import type { InstantWorkerJob } from '../src/main/instant-worker.js';
import { parseInstantReport } from '../src/shared/instant-plan.js';

// Real broker and private fixture session. No browser, provider, or app configuration is used.
vi.mock('electron', () => ({ app: { getPath: () => '', getVersion: () => '0.0.0' }, safeStorage: {} }));
vi.mock('../src/main/bridge.js', () => ({ cancelWorkerCommands: vi.fn() }));

const config = await import('../src/main/config.js');
const models = await import('../src/main/chat-models.js');
const broker = await import('../src/main/agents.js');
const chats = await import('../src/main/chats-at-once.js');
const sessions = await import('../src/main/session/store.js');
const { resetWorkspaces } = await import('../src/main/workspace.js');
const { initDurableStore, flushDurable, resetDurableForTests } = await import('../src/main/durable.js');
const { setInstantSendAuthority, authorizeInstantSend } = await import('../src/main/instant-authority.js');
const {
  dispatchInstantWorker, instantWorkerModel, recoverInstantWorkerRef, instantWorkerOutcome, cancelInstantWorker,
  InstantWorkerCapacityError
} = await import('../src/main/instant-worker.js');

const catalog: ChatModelCatalog = {
  state: 'ready', requestedAt: null, observedAt: Date.now(),
  models: [
    { id: 'planner', label: 'Reasoner', efforts: ['high'] },
    { id: 'gpt-6', label: 'Family', efforts: ['none', 'high'], aliases: ['lane'] }
  ]
};
const open = vi.fn();
let dir: string;
let job: InstantWorkerJob;
const dispatch = () => dispatchInstantWorker(job, () => true);

beforeEach(async () => {
  dir = await makeTempDir('instant-worker-');
  config.initConfigPath(dir);
  initDurableStore(dir);
  sessions.initSessionStore(dir);
  const defaults = config.defaultConfig();
  vi.spyOn(config, 'getConfig').mockReturnValue({
    ...defaults, readOnly: false,
    multiAgent: { ...defaults.multiAgent, enabled: true, autoWorktrees: false, maxWorkers: 1, defaultReasoning: 'high' }
  });
  vi.spyOn(models, 'getChatModels').mockReturnValue(catalog);
  broker.onSwarmPersistNow(async () => {});
  broker.onRetiredWorkersPersistNow(async () => {});
  open.mockClear();
  broker.onSpawnRequest(open);
  const { id } = await sessions.createSession({ conversationId: 'approved' });
  job = { sessionId: id, projectId: null, conversationId: 'approved', profileId: defaults.tunnel.profileId ?? 'default',
    assignmentId: 'approved:check', model: 'gpt-6',
    task: { id: 'check', task: 'Read README.md.', verify: 'Quote the heading.', dependsOn: [] } };
});
afterEach(async () => {
  setInstantSendAuthority(null);
  broker.resetAgentsForTests();
  sessions.resetSessionStoreForTests();
  chats.resetChatsAtOnceForTests();
  resetWorkspaces();
  await flushDurable();
  resetDurableForTests();
  vi.restoreAllMocks();
  await removeTempDir(dir);
});

it('needs a positive catalog observation and exact, unambiguous canonical family with Instant', () => {
  expect(instantWorkerModel(catalog)).toBe('gpt-6');
  for (const id of ['Family', 'lane', 'planner', 'not-observed', '']) expect(instantWorkerModel(catalog, id)).toBeNull();
  for (const state of ['unavailable', 'unknown', 'pending'] as const) {
    expect(instantWorkerModel({ ...catalog, state })).toBeNull();
  }
  expect(instantWorkerModel({ ...catalog, observedAt: null })).toBeNull();
  expect(instantWorkerModel({ ...catalog, error: 'expired' })).toBeNull();
  expect(instantWorkerModel({ ...catalog, models: [...catalog.models, { id: 'other', label: 'Other', efforts: ['high'], aliases: ['gpt-6'] }] })).toBeNull();
});

it('captures only its own allocation and never uses an inherited effort, repeated dispatch or wake', async () => {
  const ref = await dispatch();
  expect(open).toHaveBeenCalledTimes(1);
  expect(open.mock.calls[0]?.[0]).toMatchObject([{ id: ref.workerId, runId: ref.runId, model: 'gpt-6', reasoningEffort: 'none' }]);
  expect(recoverInstantWorkerRef(job)).toEqual(ref);
  expect(recoverInstantWorkerRef({ ...job, sessionId: 'other' })).toBeNull();
  expect(recoverInstantWorkerRef({ ...job, projectId: 'other' })).toBeNull();
  expect(recoverInstantWorkerRef({ ...job, context: 'other' })).toBeNull();
  expect(instantWorkerOutcome(job, ref)).toEqual({ status: 'running' });
  expect(instantWorkerOutcome(job, { ...ref, runId: 'other' }).status).toBe('blocked');
  await expect(dispatch()).rejects.toThrow('already dispatched');
  const message = () => broker.sendMessage({ conversationId: job.conversationId }, ref.workerId, 'Change plans.');
  expect(message).toThrow('one-shot');
  expect(broker.bindConversation(ref.workerId, 'test-worker', ref.runId)).toBe(true);
  expect(open.mock.calls[0]?.[0]?.[0]?.task).toContain('final assistant message');
  const report = 'RESULT: INSTANT_DONE approved:check\nCHANGES: Read it\nVALIDATION: heading\nBLOCKERS: none';
  expect(broker.stageWorkerConversationFinish('unrelated-worker', report)).toBeNull();
  const staged = broker.stageWorkerConversationFinish('test-worker', report);
  expect(staged).not.toBeNull();
  expect(await broker.persistCriticalSwarmNow()).toBe(true);
  staged!.commit();
  expect(message).toThrow('one-shot');
  expect(instantWorkerOutcome(job, ref).status).toBe('done');
  expect(open).toHaveBeenCalledTimes(1);
});

it.each(['cancel', 'profile', 'model', 'read-only', 'worktrees', 'removed'] as const)(
  'rolls back before browser delivery when %s changes during durable admission', async reason => {
    let current = true;
    const mutate = vi.fn(async () => {
      if (reason === 'cancel') current = false;
      if (reason === 'profile') config.getConfig().tunnel.profileId = 'changed';
      if (reason === 'model') vi.mocked(models.getChatModels).mockReturnValue({ ...catalog, state: 'pending' });
      if (reason === 'read-only') config.getConfig().readOnly = true;
      if (reason === 'worktrees') config.getConfig().multiAgent.autoWorktrees = true;
      if (reason === 'removed') config.getConfig().multiAgent.enabled = false;
    });
    broker.onSwarmPersistNow(mutate);
    await expect(dispatchInstantWorker(job, () => current)).rejects.toThrow();
    expect(mutate).toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(broker.pendingWorkerSpawns()).toEqual([]);
  });

it('only classifies pre-admission local capacity as retryable; never a provider pause', async () => {
  await dispatch();
  job.assignmentId = 'other:check';
  await expect(dispatch()).rejects.toBeInstanceOf(InstantWorkerCapacityError);
  config.getConfig().multiAgent.chatsAtOnce = 1;
  const now = Date.now();
  for (const id of ['c1', 'c2']) chats.noteChatLimit(id, now + 60_000, now, now);
  const error = await dispatch().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(InstantWorkerCapacityError);
  expect((error as Error).message).toContain('slow down');
  expect(open).toHaveBeenCalledTimes(1);
});

it.each([
  'Done',
  'RESULT: INSTANT_DONE approved:check\nCHANGES: x\nVALIDATION: failed\nBLOCKERS: none',
  'RESULT: INSTANT_DONE approved:wrong\nCHANGES: x\nVALIDATION: verified\nBLOCKERS: none',
  'RESULT: INSTANT_DONE approved:check\nCHANGES: x\nVALIDATION: \nBLOCKERS: none',
  'RESULT: INSTANT_DONE approved:check\nCHANGES: x\nVALIDATION: true\nBLOCKERS: denied',
  'RESULT: INSTANT_BLOCKED approved:check\nCHANGES: x\nVALIDATION: false\nBLOCKERS: cap',
  'RESULT: INSTANT_DONE approved:check\nCHANGES: <placeholder>\nVALIDATION: yes\nBLOCKERS: none',
  'RESULT: INSTANT_DONE approved:check\nCHANGES: x\nVALIDATION: not verified\nBLOCKERS: none'
])('does not advance from ambiguous or incomplete reports (%#)', async report => {
  const ref = await dispatch();
  expect(broker.bindConversation(ref.workerId, 'test-worker', ref.runId)).toBe(true);
  broker.finishAgent({ conversationId: 'test-worker' }, report);
  expect(instantWorkerOutcome(job, ref).status).toBe('blocked');
});

it.each([false, true])('preserves a real blocker when a blocked report later says none (oversized: %s)', async oversized => {
  const ref = await dispatch();
  expect(broker.bindConversation(ref.workerId, 'blocked-worker', ref.runId)).toBe(true);
  const report = [
    'RESULT: INSTANT_BLOCKED approved:check',
    'CHANGES: ' + (oversized ? 'x'.repeat(4500) : 'No changes.'),
    'VALIDATION: Could not verify.',
    'BLOCKERS: The required source is missing.',
    'BLOCKERS: none'
  ].join('\n');
  const staged = broker.stageWorkerConversationFinish('blocked-worker', report);
  expect(staged).not.toBeNull();
  expect(await broker.persistCriticalSwarmNow()).toBe(true);
  staged!.commit();
  expect(instantWorkerOutcome(job, ref)).toMatchObject({ status:'blocked', result:expect.stringContaining('required source is missing') });
});

it('accepts reports with leading or trailing prose around the structured lines', async () => {
  const ref = await dispatch();
  expect(broker.bindConversation(ref.workerId, 'test-worker', ref.runId)).toBe(true);
  const report = [
    'I have finished the assigned task. Here is my report:',
    'RESULT: INSTANT_DONE approved:check',
    'CHANGES: Read the README heading.',
    'VALIDATION: Quoted the heading line.',
    'BLOCKERS: none',
    'Let me know if you need anything else!'
  ].join('\n');
  broker.finishAgent({ conversationId: 'test-worker' }, report);
  expect(instantWorkerOutcome(job, ref).status).toBe('done');
});

it('shows the real blocker when a DONE report also reports an unfinished requirement', async () => {
  const ref = await dispatch();
  expect(broker.bindConversation(ref.workerId, 'incomplete-worker', ref.runId)).toBe(true);
  broker.finishAgent({ conversationId:'incomplete-worker' }, [
    'RESULT: INSTANT_DONE approved:check',
    'CHANGES: Inspected the project.',
    'VALIDATION: Inspected the available files.',
    'BLOCKERS: The required source is missing.'
  ].join('\n'));
  expect(instantWorkerOutcome(job, ref)).toEqual({status:'blocked', result:'The required source is missing.'});
});

it.each([
  'none. Rendering is outside this module; the values can be adjusted.',
  'none for the specification; actual runtime behavior remains unverified.'
])('sends a qualified no-blocker statement to review with its caveat intact (%s)', async caveat => {
  const ref = await dispatch();
  expect(broker.bindConversation(ref.workerId, 'qualified-worker', ref.runId)).toBe(true);
  const report = [
    'RESULT: INSTANT_DONE approved:check', 'CHANGES: Inspected the project.',
    'VALIDATION: Inspected the available files.', `BLOCKERS: ${caveat}`
  ].join('\n');
  broker.finishAgent({ conversationId:'qualified-worker' }, report);
  expect(instantWorkerOutcome(job, ref)).toEqual({status:'done', result:report});
});

it('does not drop a qualified blocker when an automatic JSON check only sees CHANGES', async () => {
  job.task = { ...job.task, resultFormat:'json-object' };
  const ref = await dispatch();
  expect(broker.bindConversation(ref.workerId, 'qualified-json', ref.runId)).toBe(true);
  broker.finishAgent({ conversationId:'qualified-json' }, [
    'RESULT: INSTANT_DONE approved:check', 'CHANGES: {"path":"README.md"}',
    'VALIDATION: Inspected the source.', 'BLOCKERS: none for this file; another required file is unavailable.'
  ].join('\n'));
  expect(instantWorkerOutcome(job, ref)).toMatchObject({status:'blocked', result:expect.stringContaining('another required file')});
});

it('accepts reports where structured fields appear in a different order', async () => {
  const ref = await dispatch();
  expect(broker.bindConversation(ref.workerId, 'test-worker', ref.runId)).toBe(true);
  const report = [
    'RESULT: INSTANT_DONE approved:check',
    'VALIDATION: Quoted the heading line.',
    'CHANGES: Read the README heading.',
    'BLOCKERS: none'
  ].join('\n');
  broker.finishAgent({ conversationId: 'test-worker' }, report);
  expect(instantWorkerOutcome(job, ref).status).toBe('done');
});

it.each([
  ['missing validation', ['CHANGES: ' + 'x'.repeat(4500), 'BLOCKERS: none']],
  ['missing changes', ['VALIDATION: Confirmed. ' + 'x'.repeat(4500), 'BLOCKERS: none']],
  ['missing blockers', ['CHANGES: ' + 'x'.repeat(4500), 'VALIDATION: Confirmed.']],
  ['contradictory blockers', ['CHANGES: ' + 'x'.repeat(4500), 'VALIDATION: Confirmed.', 'BLOCKERS: A required file is missing.', 'BLOCKERS: none']],
  ['contradictory results', ['CHANGES: ' + 'x'.repeat(4500), 'VALIDATION: Confirmed.', 'BLOCKERS: none', 'RESULT: INSTANT_BLOCKED approved:check']]
])('never promotes an oversized report with %s to a successful outcome', async (_label, fields) => {
  const ref = await dispatch();
  expect(broker.bindConversation(ref.workerId, 'oversize-incomplete', ref.runId)).toBe(true);
  const staged = broker.stageWorkerConversationFinish('oversize-incomplete', [
    'RESULT: INSTANT_DONE approved:check', ...fields
  ].join('\n'));
  expect(staged).not.toBeNull();
  expect(await broker.persistCriticalSwarmNow()).toBe(true);
  staged!.commit();
  expect(instantWorkerOutcome(job, ref).status).toBe('blocked');
});

it.each([
  ['missing blockers', 'CHANGES: Answer\nVALIDATION: Checked.'],
  ['conflicting blockers', 'CHANGES: Answer\nVALIDATION: Checked.\nBLOCKERS: Source unavailable.\nBLOCKERS: none'],
  ['conflicting results', 'CHANGES: Answer\nVALIDATION: Checked.\nBLOCKERS: none\nRESULT: INSTANT_BLOCKED approved:check']
])('does not accept an ordinary report with %s', async (_label, fields) => {
  const ref = await dispatch();
  expect(broker.bindConversation(ref.workerId, 'incomplete-worker', ref.runId)).toBe(true);
  broker.finishAgent({ conversationId:'incomplete-worker' }, `RESULT: INSTANT_DONE approved:check\n${fields}`);
  expect(instantWorkerOutcome(job, ref).status).toBe('blocked');
});

it('fails closed across authority startup, errors and shutdown during an authorization', async () => {
  const grant = () => authorizeInstantSend('x:a', 'run', 'worker-1', 'send');
  expect(await grant()).toBe(false);
  setInstantSendAuthority(async () => { throw new Error('inaccessible ledger'); });
  expect(await grant()).toBe(false);
  setInstantSendAuthority(async () => { setInstantSendAuthority(null); return true; });
  expect(await grant()).toBe(false);
});

it('cancels the exact worker and persists revocation, never another run with the same worker number', async () => {
  const ref = await dispatch();
  const { cancelWorkerCommands } = await import('../src/main/bridge.js');
  const save = vi.fn(async () => {});
  broker.onSwarmPersistNow(save);
  await cancelInstantWorker(job, { ...ref, runId: 'other' });
  expect(broker.pendingWorkerSpawns()).toHaveLength(1);
  await cancelInstantWorker(job, ref);
  expect(save).toHaveBeenCalled();
  expect(broker.pendingWorkerSpawns()).toEqual([]);
  expect(cancelWorkerCommands).toHaveBeenCalledWith(expect.any(String), ref.workerId, ref.runId);
});

it('gives a fresh correction attempt read-only broker authority, even for a plain-text task', async () => {
  job.task = { ...job.task, task: 'A'.repeat(1200), verify: 'B'.repeat(500) };
  const priorRef = await dispatch();
  expect(broker.bindConversation(priorRef.workerId, 'initial-worker', priorRef.runId)).toBe(true);
  const priorReport = 'RESULT: INSTANT_DONE approved:check\nCHANGES: ' + String.fromCharCode(34).repeat(1300) + '\nVALIDATION: heading\nBLOCKERS: none';
  broker.finishAgent({ conversationId: 'initial-worker' }, priorReport);
  job = { ...job, assignmentId: 'approved_r1:check', correction: {
    attempt: 1, feedback: 'What did you see? ' + String.fromCharCode(34).repeat(500), priorReport, priorRef
  } };
  await expect(dispatchInstantWorker({ ...job, correction: { ...job.correction!, priorReport: 'Fabricated.' } }, () => true))
    .rejects.toThrow('previous confirmed worker report');
  const retry = await dispatch();
  expect(retry).not.toEqual(priorRef);
  expect(open.mock.calls.at(-1)?.[0]?.[0]?.task).toContain('Do not repeat execution');
  expect(open.mock.calls.at(-1)?.[0]?.[0]?.task.length).toBeLessThanOrEqual(broker.MAX_AGENT_TASK_CHARS);
  expect(broker.bindConversation(retry.workerId, 'correction-worker', retry.runId)).toBe(true);
  expect(broker.instantReaderRestricted('correction-worker')).toBe(true);
  expect(broker.instantReaderRestricted('initial-worker')).toBe(false);
  expect(instantWorkerOutcome(job, priorRef).status).toBe('blocked');
  expect(instantWorkerOutcome(job, retry).status).toBe('running');
});

it.each(['plain', 'json-object'] as const)('matches a correction to the same parsed %s report accepted at completion', async format => {
  if (format === 'json-object') job.task = { ...job.task, resultFormat: 'json-object' };
  const priorRef = await dispatch();
  expect(broker.bindConversation(priorRef.workerId, 'initial-worker', priorRef.runId)).toBe(true);
  const changes = format === 'json-object' ? '{"heading":"README"}' : 'Read the README heading.';
  const priorReport = [
    'Here is the completed work:',
    'RESULT: INSTANT_DONE approved:check',
    'VALIDATION: Confirmed the heading.',
    `CHANGES: ${changes}`,
    'BLOCKERS: none'
  ].join('\n');
  broker.finishAgent({ conversationId: 'initial-worker' }, priorReport);
  const outcome = instantWorkerOutcome(job, priorRef);
  expect(outcome).toEqual({ status: 'done', result: format === 'json-object' ? changes : priorReport });
  job = { ...job, assignmentId: 'approved_r1:check', correction: {
    attempt: 1, feedback: 'Clarify the evidence.', priorReport: outcome.status === 'done' ? outcome.result : '', priorRef
  } };
  await expect(dispatchInstantWorker({ ...job, correction: { ...job.correction!, priorReport: 'Fabricated.' } }, () => true))
    .rejects.toThrow('previous confirmed worker report');
  await expect(dispatch()).resolves.toMatchObject({ workerId: expect.any(String), runId: expect.any(String) });
});

it.each(['INSTANT_BLOCKED', 'INSTANT_DONE'] as const)('retains the actual blocker or fits an overlong %s browser report without inventing success', async marker => {
  const ref = await dispatch();
  expect(broker.bindConversation(ref.workerId, 'oversize-worker', ref.runId)).toBe(true);
  const report = [
    'RESULT: ' + marker + ' approved:check',
    'CHANGES: ' + 'large source payload '.repeat(350),
    'VALIDATION: only a static inspection ran.',
    'BLOCKERS: ' + (marker === 'INSTANT_BLOCKED' ? 'Runtime check could not run.' : 'none')
  ].join('\n');
  const staged = broker.stageWorkerConversationFinish('oversize-worker', report);
  expect(staged).not.toBeNull();
  expect(await broker.persistCriticalSwarmNow()).toBe(true);
  staged!.commit();
  const result = instantWorkerOutcome(job, ref);
  if (marker === 'INSTANT_BLOCKED') {
    // A blocked report keeps its actual blocker, not a generic message.
    expect(result).toMatchObject({ status: 'blocked', result: expect.stringContaining('Runtime check could not run.') });
    expect(result).not.toMatchObject({ result: expect.stringContaining('large source payload') });
  } else {
    // A done report keeps its DONE status: CHANGES is truncated with a pointer to the
    // worker chat, but VALIDATION and BLOCKERS are preserved for the prime to evaluate.
    expect(result).toMatchObject({ status: 'done' });
    // The full 350x payload must not survive; a truncation marker must be present.
    expect(result).not.toMatchObject({ result: expect.stringContaining('large source payload '.repeat(300)) });
    expect(result).toMatchObject({ result: expect.stringContaining('truncated') });
    // VALIDATION evidence is preserved for the prime.
    expect(result).toMatchObject({ result: expect.stringContaining('static inspection') });
  }
});

it('retains the end of long validation evidence when fitting a completed report', async () => {
  const ref = await dispatch();
  expect(broker.bindConversation(ref.workerId, 'oversize-evidence', ref.runId)).toBe(true);
  const report = [
    'RESULT: INSTANT_DONE approved:check', 'CHANGES: ' + 'x'.repeat(4500),
    'VALIDATION: ' + 'Observed details. '.repeat(60) + 'FINAL EVIDENCE CAVEAT', 'BLOCKERS: none'
  ].join('\n');
  const staged = broker.stageWorkerConversationFinish('oversize-evidence', report);
  expect(staged).not.toBeNull();
  expect(await broker.persistCriticalSwarmNow()).toBe(true);
  staged!.commit();
  expect(instantWorkerOutcome(job, ref)).toMatchObject({status:'done', result:expect.stringContaining('FINAL EVIDENCE CAVEAT')});
});

it('blocks rather than hiding validation evidence that cannot fit in the handoff', async () => {
  const ref = await dispatch();
  expect(broker.bindConversation(ref.workerId, 'oversize-validation', ref.runId)).toBe(true);
  const report = [
    'RESULT: INSTANT_DONE approved:check', 'CHANGES: An answer.',
    'VALIDATION: ' + 'Observed details. '.repeat(400) + 'FINAL EVIDENCE CAVEAT', 'BLOCKERS: none'
  ].join('\n');
  const staged = broker.stageWorkerConversationFinish('oversize-validation', report);
  expect(staged).not.toBeNull();
  expect(await broker.persistCriticalSwarmNow()).toBe(true);
  staged!.commit();
  expect(instantWorkerOutcome(job, ref).status).toBe('blocked');
});

it('keeps a truncated formatted answer valid and readable as JSON', async () => {
  const ref = await dispatch();
  expect(broker.bindConversation(ref.workerId, 'oversize-formatted', ref.runId)).toBe(true);
  const answer = ('First line with a quote " and an emoji 🐦.\n\n' + 'More text. '.repeat(40)).repeat(15);
  const report = [
    'RESULT: INSTANT_DONE approved:check', 'CHANGES: ANSWER_JSON ' + JSON.stringify(answer),
    'VALIDATION: Checked the answer.', 'BLOCKERS: none'
  ].join('\n');
  const staged = broker.stageWorkerConversationFinish('oversize-formatted', report);
  expect(staged).not.toBeNull();
  expect(await broker.persistCriticalSwarmNow()).toBe(true);
  staged!.commit();
  const result = instantWorkerOutcome(job, ref);
  expect(result.status).toBe('done');
  if (result.status !== 'done') throw new Error('Expected a fitted answer');
  const parsed = parseInstantReport(result.result, job.assignmentId);
  expect(parsed.changes).toMatch(/^ANSWER_JSON /);
  const fitted = JSON.parse(parsed.changes!.slice('ANSWER_JSON '.length));
  expect(fitted).toContain('First line with a quote " and an emoji 🐦.\n\n');
  expect(fitted).toContain('[truncated');
});
