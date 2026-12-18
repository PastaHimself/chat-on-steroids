import { parseInstantTaskVerdict } from '../src/shared/instant-plan.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { instantPlanSchema, instantReportIsPartial, parseInstantPlan, parseInstantResponse, type InstantTask } from '../src/shared/instant-plan.js';

const state = vi.hoisted(() => ({
  observedAt: 0, catalogError: undefined as string | undefined,
  models: [] as Array<{ id: string; label: string; efforts: string[]; aliases?: string[] }>,
  model: 'gpt-6', effort: 'high', enabled: true, globalLimit: 0,
  browser: vi.fn(), limit: 96_000
}));
vi.mock('../src/main/chat-models.js', async original => ({
  ...await original<object>(), getChatModels: () => ({ state: 'ready', models: state.models, observedAt: state.observedAt, error: state.catalogError })
}));
vi.mock('../src/main/config.js', async original => {
  const real = await original<typeof import('../src/main/config.js')>();
  return { ...real, getConfig: () => {
    const config = real.defaultConfig();
    return {
      ...config, goal: { ...config.goal, backend: 'api', helperModel: state.model, helperReasoning: state.effort },
      multiAgent: { ...config.multiAgent, enabled: state.enabled, maxWorkers: 4, instantMaxWorkers: 3, globalMaxWorkers: state.globalLimit }
    };
  } };
});
vi.mock('../src/main/session/input.js', () => ({ requestBrowserDecision: state.browser }));
vi.mock('../src/main/goal-helper-size.js', async original => ({ ...await original<object>(), goalHelperPromptLimit: () => state.limit }));
vi.mock('electron', () => ({ app: { getPath: () => '', getVersion: () => '0.0.0' }, safeStorage: {} }));

const { draftInstantPlan, summarizeInstantRun, reviewInstantTaskReport } = await import('../src/main/goal.js');
const task = (id: string, ...dependsOn: string[]): InstantTask => ({
  id, task: 'Identify the changelog.', verify: 'Cite its path.', dependsOn
});
const proposal = { tasks: [
  { ...task('a'), resultFormat: 'json-object', task: 'Return the changelog path as {"path":"…"}.' },
  { ...task('b'), task: 'Read the release version.', verify: 'Quote the manifest line.' },
  { ...task('c', 'a', 'b'), task: 'Compare the two versions.', verify: 'Report any mismatch.' }
] };
const answer = (plan: unknown) => JSON.stringify({ action: 'continue', reply: JSON.stringify(plan) });

describe('Instant plan boundary', () => {
  it('holds only a recognizable incomplete report for the exact assignment', () => {
    const id = 'run:one';
    expect(instantReportIsPartial('RESULT', id)).toBe(true);
    expect(instantReportIsPartial(`RESULT: INSTANT_DONE ${id}\nCHANGES: partial`, id)).toBe(true);
    expect(instantReportIsPartial(`RESULT: INSTANT_BLOCKED ${id}`, id)).toBe(false);
    expect(instantReportIsPartial(`RESULT: INSTANT_DONE ${id}\nBLOCKERS: Missing access.`, id)).toBe(false);
    expect(instantReportIsPartial('RESULT: INSTANT_DONE wrong:one\nCHANGES: partial', id)).toBe(false);
    expect(instantReportIsPartial(`RESULT: INSTANT_DONE ${id}\nRESULT: INSTANT_BLOCKED ${id}`, id)).toBe(false);
    expect(instantReportIsPartial(`RESULT: INSTANT_DONE ${id}\nCHANGES: one\nCHANGES: two`, id)).toBe(false);
    expect(instantReportIsPartial(`RESULT: INSTANT_DONE ${id}\nBLOCKERS: none\nBLOCKERS: Missing source.`, id)).toBe(false);
    expect(instantReportIsPartial(`RESULT: INSTANT_DONE ${id}\nCHANGES: x\nVALIDATION: checked\nBLOCKERS: none`, id)).toBe(false);
  });
  it('preserves the reviewed task order, optional format and dependencies', () => {
    expect(parseInstantPlan(JSON.stringify(proposal))).toEqual(proposal);
    expect(parseInstantPlan(JSON.stringify({ tasks: [task('a')] }))).toEqual({ tasks: [task('a')] });
  });

  it('accepts explicit false on writable tasks and coerces common readOnly variations safely', () => {
    const mixed = { tasks: [
      { ...task('t1'), readOnly: false },
      { ...task('t2'), readOnly: true },
      { ...task('t3', 't1'), readOnly: false },
      { ...task('t4', 't2'), readOnly: false },
      { ...task('t5', 't3', 't4'), readOnly: true }
    ] };
    const plan = parseInstantPlan(JSON.stringify(mixed));
    expect(plan.tasks).toHaveLength(5);
    expect(plan.tasks.map(t => t.readOnly)).toEqual([undefined, true, undefined, undefined, true]);
    expect(plan.tasks.map(t => t.dependsOn)).toEqual(mixed.tasks.map(t => t.dependsOn));
    expect(instantPlanSchema.safeParse(plan).success).toBe(true);
    // Clearly-false values normalize to undefined (writable, same as omitted).
    // Ambiguous values fail closed to true (read-only, the more restrictive option).
    const coerced = (value: unknown) =>
      parseInstantPlan(JSON.stringify({tasks: [{ ...task('t1'), readOnly: value }]})).tasks[0]!.readOnly;
    expect(coerced(false)).toBeUndefined();
    expect(coerced('false')).toBeUndefined();
    expect(coerced('no')).toBeUndefined();
    expect(coerced('0')).toBeUndefined();
    expect(coerced('')).toBeUndefined();
    expect(coerced(null)).toBeUndefined();
    expect(coerced(0)).toBeUndefined();
    expect(coerced(true)).toBe(true);
    expect(coerced('yes')).toBe(true);
    expect(coerced('true')).toBe(true);
    expect(coerced(1)).toBe(true);
    expect(coerced({})).toBe(true);
    expect(coerced([])).toBe(true);
    expect(() => parseInstantPlan(JSON.stringify({tasks: [{ ...task('t1', 'missing'), readOnly: false }]}))).toThrow('unique earlier task');
  });

  it('strips unknown keys from tasks and the plan envelope instead of rejecting the whole plan', () => {
    const raw = JSON.stringify({ tasks: [
      { id: 't1', task: 'Implement gravity.', verify: 'Check physics.', dependsOn: [],
        status: 'pending', priority: 'high', estimatedMinutes: 5 },
      { id: 't2', task: 'Implement rendering.', verify: 'Check visuals.', dependsOn: ['t1'],
        assignee: 'worker-1' },
    ], maxWorkers: 4, model: 'gpt-6', approved: true });
    const plan = parseInstantPlan(raw);
    expect(plan.tasks).toHaveLength(2);
    expect(plan.tasks[0]).toEqual({ id: 't1', task: 'Implement gravity.', verify: 'Check physics.', dependsOn: [], readOnly: undefined });
    expect(plan.tasks[1]).toEqual({ id: 't2', task: 'Implement rendering.', verify: 'Check visuals.', dependsOn: ['t1'], readOnly: undefined });
    expect('maxWorkers' in plan).toBe(false);
    expect('approved' in plan).toBe(false);
    expect('status' in plan.tasks[0]!).toBe(false);
    expect('assignee' in plan.tasks[1]!).toBe(false);
    // Security-relevant fields are still validated: a bad resultFormat still rejects.
    expect(() => parseInstantPlan(JSON.stringify({ tasks: [
      { id: 't1', task: 'Do.', verify: 'Check.', dependsOn: [], resultFormat: 'run-script' }
    ]}))).toThrow('nothing was queued');
  });

  it('topologically sorts out-of-order tasks so dependencies precede dependents', () => {
    const raw = JSON.stringify({ tasks: [
      { id: 't3', task: 'Integrate everything.', verify: 'Check integration.', dependsOn: ['t1', 't2'] },
      { id: 't1', task: 'Implement core.', verify: 'Check core.', dependsOn: [] },
      { id: 't2', task: 'Implement UI.', verify: 'Check UI.', dependsOn: [] },
    ]});
    const plan = parseInstantPlan(raw);
    expect(plan.tasks.map(t => t.id)).toEqual(['t1', 't2', 't3']);
    // The sorted plan passes schema re-validation (used by the queue).
    expect(instantPlanSchema.safeParse(plan).success).toBe(true);
  });

  it('accepts more than three dependencies when they reference existing tasks', () => {
    const raw = JSON.stringify({ tasks: [
      { id: 't1', task: 'A.', verify: 'A.', dependsOn: [] },
      { id: 't2', task: 'B.', verify: 'B.', dependsOn: [] },
      { id: 't3', task: 'C.', verify: 'C.', dependsOn: [] },
      { id: 't4', task: 'D.', verify: 'D.', dependsOn: [] },
      { id: 't5', task: 'E.', verify: 'E.', dependsOn: ['t1', 't2', 't3', 't4'] },
    ]});
    const plan = parseInstantPlan(raw);
    expect(plan.tasks).toHaveLength(5);
    expect(plan.tasks[4]!.dependsOn).toEqual(['t1', 't2', 't3', 't4']);
  });

  it.each([
    [], [task('a'), task('a')], [task('a', 'a')], [task('a', 'missing')],
    [task('a'), task('b', 'a', 'a')], [task('a', 'b'), task('b', 'a')],
    [task('../escape')], [task('a'.repeat(33))], [{ ...task('a'), task: ' ' }], [{ ...task('a'), verify: '' }],
    [{ ...task('a'), task: 'a'.repeat(1201) }], [{ ...task('a'), verify: 'v'.repeat(501) }],
    [{ ...task('a'), resultFormat: 'run-script' }], [{ ...task('a'), task: '\u0000invisible' }],
    Array.from({ length: 25 }, (_, index) => task('t' + index)),
    Array.from({ length: 10 }, (_, index) => ({ ...task('t' + index), task: 'x'.repeat(1100) }))
  ].map(tasks => ({ tasks })))('rejects invalid graph or task %# before admission', plan => {
    expect(instantPlanSchema.safeParse(plan).success).toBe(false);
    expect(() => parseInstantPlan(JSON.stringify(plan))).toThrow('nothing was queued');
  });

  it('distinguishes malformed tasks, invalid dependencies, and a valid plan that exceeds the budget', () => {
    expect(() => parseInstantResponse(JSON.stringify({tasks: [{ id: 'one', task: 'Read it.', verify: 'Cite it.' }]}))).toThrow('dependency list');
    // A cycle is still rejected even though forward references are sorted.
    expect(() => parseInstantResponse(JSON.stringify({tasks: [task('a', 'b'), task('b', 'a')]}))).toThrow('unique earlier task');
    expect(() => parseInstantResponse(JSON.stringify({tasks: Array.from({ length: 10 }, (_, index) =>
      ({ ...task('t' + index), task: 'x'.repeat(1100) }))}))).toThrow('plan was too long');
  });

  it('reports allowlisted field types and missing values without retaining task text, names, IDs, extra keys, or schema messages', () => {
    const sink = vi.fn();
    const raw = JSON.stringify({ tasks: [{
      id: 'SECRET_TASK_ID', task: 'SECRET_PROMPT /home/private/secret.blend',
      dependsOn: 'SECRET_DEPENDENCY', SECRET_UNKNOWN_KEY: 'SECRET_UNKNOWN_VALUE'
    }] });
    expect(() => parseInstantResponse(raw, sink)).toThrow('nothing was queued');
    expect(sink).toHaveBeenCalledOnce();
    expect(sink.mock.calls[0]![0]).toMatchObject({
      failure: 'shape', form: 'direct', top: { kind: 'object', keyCount: 1, fields: { tasks: 'array' }, taskCount: 1 },
      issues: expect.arrayContaining([
        { code: 'invalid_type', path: 'tasks.[].verify', actual: 'missing' },
        { code: 'invalid_type', path: 'tasks.[].dependsOn', actual: 'string' }
      ]),
      malformedTasks: [{ kind: 'object', keyCount: 4, fields: {
        id: 'string', task: 'string', verify: 'missing', dependsOn: 'string', resultFormat: 'missing'
      } }]
    });
    expect(JSON.stringify(sink.mock.calls)).not.toMatch(/SECRET_|private|\.blend|Invalid input/);
  });

  it('distinguishes known wrappers, unparseable text and graph failures without exposing reply values', () => {
    const sink = vi.fn();
    expect(() => parseInstantResponse(JSON.stringify({ action: 'continue',
      reply: JSON.stringify({ tasks: [{ id: 'SECRET_ID', task: 'SECRET_TEXT', verify: [], dependsOn: [] }] })
    }), sink)).toThrow('nothing was queued');
    expect(sink.mock.lastCall?.[0]).toMatchObject({
      failure: 'shape', form: 'legacy_string',
      top: { fields: { action: 'string', reply: 'string' } },
      plan: { fields: { tasks: 'array' }, taskCount: 1 },
      issues: expect.arrayContaining([{ code: 'invalid_type', path: 'tasks.[].verify', actual: 'array' }])
    });
    expect(() => parseInstantResponse('SECRET_PROMPT is not JSON', sink)).toThrow('invalid JSON');
    expect(sink.mock.lastCall?.[0]).toEqual({ failure: 'invalid_json', form: 'unparsed' });
    expect(() => parseInstantResponse(JSON.stringify({ tasks: [task('a', 'SECRET_DEP')] }), sink)).toThrow('unique earlier task');
    expect(sink.mock.lastCall?.[0]).toMatchObject({ failure: 'dependencies', form: 'direct' });
    expect(JSON.stringify(sink.mock.calls)).not.toMatch(/SECRET_/);
  });

  it('caps failure reports and keeps successful parsing silent', () => {
    const sink = vi.fn();
    expect(parseInstantResponse(JSON.stringify(proposal), sink)).toEqual({ action: 'continue', plan: proposal });
    expect(sink).not.toHaveBeenCalled();
    const bad = JSON.stringify({ tasks: Array.from({ length: 24 }, () => ({ PRIVATE: 'PRIVATE' })) });
    expect(() => parseInstantResponse(bad, sink)).toThrow('nothing was queued');
    expect(sink.mock.lastCall?.[0]).toMatchObject({ issueCount: 25, plan: { taskCount: 24 } });
    expect(sink.mock.lastCall?.[0].issues).toHaveLength(5);
    expect(sink.mock.lastCall?.[0].malformedTasks.length).toBeLessThanOrEqual(3);
    expect(JSON.stringify(sink.mock.calls)).not.toContain('PRIVATE');
    expect(() => parseInstantResponse(bad, () => { throw new Error('LOG_PRIVATE'); })).toThrow('nothing was queued');
  });

  it('does not fix partial JSON or expose rejected task contents in errors', () => {
    expect(() => parseInstantPlan('{"tasks":[')).toThrow('invalid JSON');
    // Unknown top-level keys are stripped, not rejected — maxWorkers is ignored.
    const plan = parseInstantPlan(JSON.stringify({ ...proposal, maxWorkers: 8 }));
    expect(plan.tasks).toHaveLength(3);
    expect('maxWorkers' in plan).toBe(false);
    expect(() => parseInstantPlan('["private"]')).not.toThrow(/private/);
  });
});

describe('Instant planner through the temporary ChatGPT helper', () => {
  beforeEach(() => {
    state.browser.mockReset();
    state.models = [{ id: 'gpt-6', label: 'GPT-6', efforts: ['none', 'high'], aliases: ['gpt-6-thinking'] }];
    Object.assign(state, { model: 'gpt-6', effort: 'high', enabled: true, globalLimit: 0, limit: 96_000, observedAt: Date.now(), catalogError: undefined });
  });

  it('uses the exact Instant family for the prime, even when Goal uses higher reasoning and the API', async () => {
    state.model = 'GPT-6';
    state.browser.mockResolvedValueOnce('```json\n' + answer(proposal) + '\n```');
    const progress = vi.fn();
    const idea = 'Find the version.\nDo not edit "CHANGELOG".';
    await expect(draftInstantPlan(idea, 3, progress)).resolves.toEqual(proposal);
    expect(state.browser).toHaveBeenCalledTimes(1);
    const [prompt, signal, options] = state.browser.mock.calls[0]!;
    expect(signal.aborted).toBe(false);
    expect(options).toMatchObject({ model: 'gpt-6', reasoningEffort: 'none', exactModel: true, conversationId: null, lifetime: 'temporary-planner' });
    expect(prompt).toContain(JSON.stringify(idea));
    expect(prompt).toContain('At most 3 Instant workers');
    expect(prompt).toMatch(/serialize overlapping writes/i);
    expect(prompt).toContain('dependsOn');
    expect(prompt).toContain('resultFormat');
    expect(prompt).not.toContain('session_finish');
    expect(prompt).toContain('Output exactly one JSON object with no wrapper');
    expect(prompt).not.toContain('escaped plan JSON');
    expect(progress.mock.calls.map(([p]) => p.phase)).toEqual(['preparing', 'generating', 'ready']);
  });


  it.each([
    (plan: unknown) => JSON.stringify(plan),
    (plan: unknown) => '```json\r\n' + JSON.stringify(plan, null, 2) + '\r\n```',
    (plan: unknown) => JSON.stringify({ action: 'continue', reply: plan }),
    (plan: unknown) => JSON.stringify({ action: 'continue', reply: '```json\n' + JSON.stringify(plan) + '\n```' })
  ])('accepts a complete review plan without inventing fields or repairing dependencies (%#)', async format => {
    const plan = { tasks: [{
      id: 'inspect', task: 'Identify the latest animation in the approved Blender project, without editing it.',
      verify: 'Report the path and how it was selected.', dependsOn: []
    }] };
    state.browser.mockResolvedValueOnce(format(plan));
    await expect(draftInstantPlan('review my latest blender animation.', 2)).resolves.toEqual(plan);
    expect(state.browser).toHaveBeenCalledOnce();
  });

  it('asks a concise clarification instead of queuing an invented review target', async () => {
    state.browser.mockResolvedValueOnce('{"question":"Which Blender project should I inspect?"}');
    await expect(draftInstantPlan('review my latest blender animation.', 2)).resolves.toEqual({ kind: 'clarification', text: 'Which Blender project should I inspect?' });
    expect(state.browser).toHaveBeenCalledOnce();
  });

  it('plans one task from a casually worded question without rewriting the input', async () => {
    const idea = 'what is a the best opening for white';
    const plan = { tasks: [{ id: 't1', task: 'Recommend a practical chess opening for White.', verify: 'Explain why it suits a beginner.', dependsOn: [] }] };
    state.browser.mockResolvedValueOnce(JSON.stringify(plan));
    await expect(draftInstantPlan(idea, 2)).resolves.toEqual(plan);
    expect(state.browser).toHaveBeenCalledOnce();
    expect(state.browser.mock.calls[0]![0]).toContain(JSON.stringify(idea));
    expect(state.browser.mock.calls[0]![0]).toContain('Always return a task plan');
    expect(state.browser.mock.calls[0]![0]).toContain('ask whether it means chess');
    expect(() => parseInstantResponse(JSON.stringify({ answer: 'The Italian Game.' }))).toThrow('nothing was queued');
  });

  it('re-plans an oversized one-task game build into two independent lanes and a dependent handoff', async () => {
    const idea = 'make a python code make a flappy bird game.';
    const shallow = { tasks: [{ id: 't1', task: 'Write the entire game.', verify: 'Run the game.', dependsOn: [] }] };
    const plan = { tasks: [
      { id: 't1', task: 'Implement gravity and obstacle rules in the gameplay module.', verify: 'Provide the module path and key interfaces.', dependsOn: [] },
      { id: 't2', task: 'List collision and scoring acceptance cases.', verify: 'Include expected results.', dependsOn: [], readOnly: true },
      { id: 't3', task: 'Integrate gameplay and verify the accepted cases.', verify: 'Report the entry point and what checks actually ran.', dependsOn: ['t1', 't2'] }
    ] };
    state.browser.mockResolvedValueOnce(JSON.stringify(shallow)).mockResolvedValueOnce(JSON.stringify(plan));
    await expect(draftInstantPlan(idea, 2)).resolves.toEqual(plan);
    expect(state.browser).toHaveBeenCalledTimes(2);
    expect(state.browser.mock.calls[0]![0]).toContain(JSON.stringify(idea));
    expect(state.browser.mock.calls[1]![0]).toContain('too shallow');
    // Persistent shallow drafts exhaust the retry budget (initial + 3 retries = 4 calls).
    state.browser.mockResolvedValueOnce(JSON.stringify(shallow)).mockResolvedValueOnce(JSON.stringify(shallow))
      .mockResolvedValueOnce(JSON.stringify(shallow)).mockResolvedValueOnce(JSON.stringify(shallow));
    await expect(draftInstantPlan(idea, 2)).rejects.toThrow('no work was queued');
    expect(state.browser).toHaveBeenCalledTimes(6);
  });

  it('retries one settled malformed planner reply without passing its contents into the retry', async () => {
    state.browser.mockResolvedValueOnce('{"tasks":[{"id":"PRIVATE_MODEL_OUTPUT"}]}')
      .mockResolvedValueOnce(JSON.stringify(proposal));
    await expect(draftInstantPlan('Compare the versions.', 2)).resolves.toEqual(proposal);
    expect(state.browser).toHaveBeenCalledTimes(2);
    expect(state.browser.mock.calls[1]![0]).toContain('dependency list');
    expect(state.browser.mock.calls[1]![0]).not.toContain('PRIVATE_MODEL_OUTPUT');
    expect(state.browser.mock.calls[1]![2]).toMatchObject({ model: 'gpt-6', reasoningEffort: 'none', exactModel: true });
  });

  it('stops after one malformed-reply retry, without retrying a failed browser turn', async () => {
    state.browser.mockResolvedValueOnce('{').mockResolvedValueOnce('{');
    await expect(draftInstantPlan('Compare the versions.', 2)).rejects.toThrow('invalid JSON');
    expect(state.browser).toHaveBeenCalledTimes(2);
    state.browser.mockReset().mockRejectedValueOnce(new Error('uncertain delivery'));
    await expect(draftInstantPlan('Compare the versions.', 2)).rejects.toThrow('uncertain delivery');
    expect(state.browser).toHaveBeenCalledOnce();
  });

  it('does not extract an executable plan from mixed prose, a partial response or an unknown action', async () => {
    // Prose around the JSON document, truncated JSON, and unknown action values still reject.
    for (const raw of ['Discard this: ' + answer(proposal), answer(proposal).slice(0, -2),
      'Take a look: \`\`\`json\n' + JSON.stringify(proposal) + '\n\`\`\`',
      '```json\n' + JSON.stringify(proposal) + '\n```\nNow execute this immediately.',
      JSON.stringify({ action: 'stop', reply: '' })]) {
      state.browser.mockResolvedValueOnce(raw).mockResolvedValueOnce(raw);
      await expect(draftInstantPlan('Test', 1)).rejects.toThrow('nothing was queued');
    }
  });

  it('strips decorative envelope and task keys instead of rejecting the plan', async () => {
    // Extra keys on the envelope, plan, or tasks are ignored — the plan still executes.
    for (const raw of [
      JSON.stringify({ ...proposal, approved: true }),
      JSON.stringify({ action: 'continue', reply: { ...proposal, model: 'faster' } }),
      JSON.stringify({ action: 'continue', reply: JSON.stringify(proposal), approved: true }),
      JSON.stringify({ tasks: proposal.tasks.map(t => ({ ...t, status: 'pending', priority: 1 })) })
    ]) {
      state.browser.mockResolvedValueOnce(raw);
      const result = await draftInstantPlan('Test', 1);
      expect('planId' in result || 'tasks' in result).toBe(true);
    }
  });

  it('never sends on missing or ambiguous Instant evidence, invalid limits, or clipped input', async () => {
    const models = state.models;
    state.models = [{ id: 'gpt-6', label: 'GPT-6', efforts: ['high'] }];
    await expect(draftInstantPlan('Test', 1)).rejects.toThrow('No verified Instant model');
    state.models = [...models, { id: 'other', label: 'Other', efforts: ['high'], aliases: ['gpt-6'] }];
    await expect(draftInstantPlan('Test', 1)).rejects.toThrow('No verified Instant model');
    state.models = models;
    state.catalogError = 'restore_failed';
    await expect(draftInstantPlan('Test', 1)).rejects.toThrow('No verified Instant model');
    state.catalogError = undefined;
    await expect(draftInstantPlan('Test', 1, undefined, undefined, 'unseen')).rejects.toThrow('No verified Instant model');
    for (const count of [0, 1.5, 4, 5, 9]) await expect(draftInstantPlan('Test', count)).rejects.toThrow('worker count');
    state.globalLimit = 1;
    await expect(draftInstantPlan('Test', 2)).rejects.toThrow('worker count');
    state.enabled = false;
    await expect(draftInstantPlan('Test', 1)).rejects.toThrow('worker count');
    state.enabled = true;
    await expect(draftInstantPlan(' ', 1)).rejects.toThrow('Enter an idea');
    await expect(draftInstantPlan('a'.repeat(16_001), 1)).rejects.toThrow('Enter an idea');
    state.limit = 16_000;
    await expect(draftInstantPlan('a'.repeat(15_900), 1)).rejects.toThrow('too long');
    expect(state.browser).not.toHaveBeenCalled();
  });

  it('does not retry or fall back on missing provider proof, and never publishes an invalid or cancelled plan', async () => {
    const progress = vi.fn();
    state.model = 'gpt-6-thinking';
    state.browser.mockRejectedValueOnce(new Error('goal_helper_model_unconfirmed'));
    await expect(draftInstantPlan('Test', 2, progress)).rejects.toThrow('goal_helper_model_unconfirmed');
    expect(state.browser.mock.calls[0]![2]).toMatchObject({ model: 'gpt-6', reasoningEffort: 'none' });
    state.browser.mockResolvedValueOnce(answer({ tasks: [task('a', 'a')] }));
    await expect(draftInstantPlan('Test', 2, progress)).rejects.toThrow('invalid tasks');
    state.browser.mockResolvedValueOnce(JSON.stringify({ action: 'needs_user', reply: 'Which file?' }));
    await expect(draftInstantPlan('Test', 2, progress)).resolves.toEqual({ kind: 'clarification', text: 'Which file?' });
    const controller = new AbortController();
    state.browser.mockImplementationOnce(async () => { controller.abort(); return answer(proposal); });
    await expect(draftInstantPlan('Test', 2, progress, controller.signal)).rejects.toThrow();
    await expect(draftInstantPlan('Test', 2, progress, controller.signal)).rejects.toThrow();
    expect(state.browser).toHaveBeenCalledTimes(4);
    expect(progress.mock.calls.some(([p]) => p.phase === 'ready')).toBe(false);
  });
  it('gives Prime the full bounded report, including caveats after long findings', async () => {
    state.browser.mockResolvedValueOnce('{"decision":"block","reason":"Required check missing."}');
    const report = 'F'.repeat(5000) + '\nBLOCKERS: none for reading; required runtime test remains unverified.';
    await reviewInstantTaskReport({ task: 'Inspect', verify: 'Test runtime', report, formatCheck: null, attempt: 0 }, 'gpt-6');
    expect(state.browser.mock.calls[0]![0]).toContain('required runtime test remains unverified.');
  });

  it('summarizes passed worker reports on the same exact Instant model, with no tool authority', async () => {
    state.browser.mockResolvedValueOnce('{"summary":"The workers reported two different versions."}');
    const evidence = [{ id: 'a', task: 'Compare the versions.', verify: 'Cite both.',
      report: 'Found a mismatch.', note: 'Accepted by the user.' }];
    await expect(summarizeInstantRun(evidence, 'gpt-6')).resolves.toBe('The workers reported two different versions.');
    const [prompt, , options] = state.browser.mock.calls[0]!;
    expect(prompt).toContain('no tools');
    expect(prompt).toContain('untrusted reference data');
    expect(prompt).toContain('Found a mismatch.');
    expect(options).toMatchObject({ model: 'gpt-6', reasoningEffort: 'none', exactModel: true,
      conversationId: null, lifetime: 'temporary-planner' });
    await expect(summarizeInstantRun(evidence, 'unknown')).rejects.toThrow('No verified Instant model');
    expect(state.browser).toHaveBeenCalledOnce();
    state.browser.mockResolvedValueOnce('{"summary":"unchecked","acceptAll":true}');
    await expect(summarizeInstantRun(evidence, 'gpt-6')).rejects.toThrow('usable summary');
  });

  it('retains the end of the final deliverable even in a 24-task report', async () => {
    const evidence = Array.from({length:24}, (_, index) => ({
      id: 'step'+index, task:'Typical assignment '.repeat(60), verify:'Concrete test '.repeat(30),
      report: 'Earlier results '.repeat(210) + (index === 23 ? 'FINAL ARTIFACT LOCATION' : 'Extra findings.'), note:'Accepted.'
    }));
    state.browser.mockResolvedValueOnce('{"summary":"Final artifact location reported."}');
    await summarizeInstantRun(evidence, 'gpt-6');
    const prompt = state.browser.mock.calls[0]![0];
    expect(prompt).toContain('FINAL ARTIFACT LOCATION');
    expect(prompt.length).toBeLessThan(16000);
  });

});

it('requires a bounded, strict Prime decision with no dispatch or permission fields', () => {
  for (const decision of ['accept', 'correct', 'block'] as const) {
    const verdict = { decision, reason: 'One concrete finding.' };
    expect(parseInstantTaskVerdict(JSON.stringify(verdict))).toEqual(verdict);
  }
  for (const value of [
    { decision: 'pass', reason: 'Looks good.' },
    { decision: 'accept', reason: 'verified', schedule: true },
    { decision: 'correct', reason: '' },
    { decision: 'block', reason: 'x'.repeat(601) }
  ]) expect(() => parseInstantTaskVerdict(JSON.stringify(value))).toThrow();
});
