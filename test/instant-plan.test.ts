import { beforeEach, describe, expect, it, vi } from 'vitest';
import { instantPlanSchema, parseInstantPlan, type InstantTask } from '../src/shared/instant-plan.js';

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

const { draftInstantPlan, summarizeInstantRun } = await import('../src/main/goal.js');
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
  it('preserves the reviewed task order, optional format and dependencies', () => {
    expect(parseInstantPlan(JSON.stringify(proposal))).toEqual(proposal);
    expect(parseInstantPlan(JSON.stringify({ tasks: [task('a')] }))).toEqual({ tasks: [task('a')] });
  });

  it.each([
    [], [task('a'), task('a')], [task('a', 'a')], [task('a', 'missing')], [task('a', 'b'), task('b')],
    [task('a'), task('b', 'a', 'a')], [task('a', 'b'), task('b', 'a')],
    [task('a'), task('b'), task('c'), task('d'), task('e', 'a', 'b', 'c', 'd')],
    [task('../escape')], [task('a'.repeat(33))], [{ ...task('a'), task: ' ' }], [{ ...task('a'), verify: '' }],
    [{ ...task('a'), task: 'a'.repeat(1201) }], [{ ...task('a'), verify: 'v'.repeat(501) }],
    [{ ...task('a'), status: 'passed' }], [{ ...task('a'), model: 'other' }],
    [{ ...task('a'), resultFormat: 'run-script' }], [{ ...task('a'), task: '\u0000invisible' }],
    Array.from({ length: 25 }, (_, index) => task('t' + index)),
    Array.from({ length: 10 }, (_, index) => ({ ...task('t' + index), task: 'x'.repeat(1100) }))
  ].map(tasks => ({ tasks })))('rejects invalid graph or task %# before admission', plan => {
    expect(instantPlanSchema.safeParse(plan).success).toBe(false);
    expect(() => parseInstantPlan(JSON.stringify(plan))).toThrow('nothing was queued');
  });

  it('does not fix partial JSON, accept runtime options or expose rejected task contents in errors', () => {
    expect(() => parseInstantPlan('{"tasks":[')).toThrow('invalid JSON');
    expect(() => parseInstantPlan(JSON.stringify({ ...proposal, maxWorkers: 8 }))).toThrow('invalid tasks');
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
    expect(prompt).toContain('serialize overlapping writes');
    expect(prompt).toContain('dependsOn');
    expect(prompt).toContain('resultFormat');
    expect(prompt).not.toContain('session_finish');
    expect(progress.mock.calls.map(([p]) => p.phase)).toEqual(['preparing', 'generating', 'ready']);
  });

  it('does not extract an executable plan from mixed prose, a partial response or an unknown envelope', async () => {
    for (const raw of ['Discard this: ' + answer(proposal), answer(proposal).slice(0, -2),
      JSON.stringify({ action: 'continue', reply: JSON.stringify(proposal), approved: true }),
      JSON.stringify({ action: 'stop', reply: '' })]) {
      state.browser.mockResolvedValueOnce(raw);
      await expect(draftInstantPlan('Test', 1)).rejects.toThrow('nothing was queued');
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
    await expect(draftInstantPlan('Test', 2, progress)).rejects.toThrow('Which file?');
    const controller = new AbortController();
    state.browser.mockImplementationOnce(async () => { controller.abort(); return answer(proposal); });
    await expect(draftInstantPlan('Test', 2, progress, controller.signal)).rejects.toThrow();
    await expect(draftInstantPlan('Test', 2, progress, controller.signal)).rejects.toThrow();
    expect(state.browser).toHaveBeenCalledTimes(4);
    expect(progress.mock.calls.some(([p]) => p.phase === 'ready')).toBe(false);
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

});
