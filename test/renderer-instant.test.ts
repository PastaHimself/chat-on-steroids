import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type { InstantControlRequest, InstantDraftRequest, InstantStartRequest, InstantView } from '../src/main/instant-controller.js';

let dom: JSDOM;
beforeEach(() => {
  vi.resetModules();
  dom = new JSDOM(readFileSync('src/renderer/index.html', 'utf8'), { url: 'https://local.test/' });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, Event: dom.window.Event });
});
afterEach(() => { dom.window.close(); vi.useRealTimers(); });
const $ = <T extends HTMLElement = HTMLButtonElement>(id: string) => document.getElementById('instant' + id) as T;
const composer = () => document.getElementById('chatInput') as HTMLTextAreaElement;
const ok = <T>(data: T) => Promise.resolve({ ok: true as const, data });
const settle = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
const change = (id: string, value: string) => {
  const field = $<HTMLInputElement>(id);
  field.value = value;
  field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
};
const scope = { sessionId: 'session-one', projectId: 'project-one' };
const task = { id: 't1', task: '<img src=x onerror=alert()>', verify: 'Compare the names.', dependsOn: [] };
const plan = { planId: 'proposal', workerModel: 'test-instant', tasks: [{ ...task, resultFormat: 'json-object' as const },
  { ...task, id: 't2', task: 'Check the patch', dependsOn: ['t1'] }] };
const view: InstantView = { ...scope, maxWorkers: 2, runId: 'run', status: 'running', notBefore: 0,
  tasks: [{ ...task, status: 'running', workerId: 'private-slot-id', dispatchId: 'run:t1' }] };

async function setup({ existing = null, limit = 2, fresh = false }: { existing?: InstantView | null; limit?: number | string; fresh?: boolean } = {}) {
  const { initInstantInline } = await import('../src/renderer/instant-inline.js');
  const api = {
    instantStatus: vi.fn((_id: string) => ok(existing)),
    instantPlan: vi.fn((_request: InstantDraftRequest) => ok(plan)),
    instantStart: vi.fn((_request: InstantStartRequest) => ok(view)),
    instantControl: vi.fn((_request: InstantControlRequest) => ok(view))
  };
  const consumed = vi.fn();
  const inline = initInstantInline(api, () => limit, () => {});
  const bound = vi.fn((id: string) => {
    inline.select(null, scope.projectId); // catalog can repaint before exact new session adoption
    inline.select(id, scope.projectId);
  });
  const owned = vi.fn(() => true);
  const submit = (value = composer().value) => {
    composer().value = value;
    inline.inputChanged();
    inline.submit({ idea: value, current: () => owned() && composer().value === value, owned, consumed, bound });
  };
  inline.select(fresh ? null : scope.sessionId, scope.projectId);
  inline.arm();
  composer().value = 'Improve tests';
  await settle();
  return { api, inline, consumed, bound, submit, owned };
}

it('uses the existing composer and non-modal dock, renders actual task and schedule details, and requires one explicit start', async () => {
  const { api, consumed, submit } = await setup();
  expect(api.instantStatus).toHaveBeenCalledWith(scope.sessionId);
  expect(api.instantPlan).not.toHaveBeenCalled();
  expect($('Panel').closest('#composerDock')).not.toBeNull();
  expect($('Panel').closest('dialog')).toBeNull();
  expect($('ChatTarget')).toBeNull();
  expect($('Idea')).toBeNull();
  expect($('Next').hidden).toBe(true);
  submit(); submit(); await settle();
  expect(api.instantPlan).toHaveBeenCalledTimes(1);
  expect(api.instantPlan).toHaveBeenCalledWith({ ...scope, idea: 'Improve tests', concurrency: 2 });
  expect($('Tasks').querySelector('img')).toBeNull();
  expect($('Tasks').textContent).toContain(task.task);
  expect($('Tasks').textContent).toContain(task.verify);
  expect($('Tasks').textContent).toContain('After: t1');
  expect($('Tasks').textContent).toContain('JSON format only');
  expect($('Tasks').textContent).toContain('You review this result.');
  expect($<HTMLDetailsElement>('PlanDetails').open).toBe(true);
  expect($('Status').textContent).toContain('Instant prime + 2 workers');
  expect($('Next').hidden).toBe(false);
  expect($('NextText').textContent).toBe(task.task);
  expect($('NextTime').textContent).toBe('After approval');
  expect($('SetupNote').hidden).toBe(true);
  expect(api.instantStart).not.toHaveBeenCalled();
  expect(consumed).not.toHaveBeenCalled();
  $('Start').click(); $('Start').click(); await settle();
  expect(api.instantStart).toHaveBeenCalledTimes(1);
  expect(api.instantStart).toHaveBeenCalledWith({ planId: 'proposal', concurrency: 2 });
  expect(consumed).toHaveBeenCalledTimes(1);
  expect($('Tasks').textContent).not.toContain('private-slot-id');
  expect($('Start').hidden).toBe(true);
});

it('limits workers to the configured cap and rejects invalid schedules before handing off epoch milliseconds', async () => {
  const { api, submit } = await setup({ limit: 1 });
  expect($('Schedule').hidden).toBe(true);
  submit(); await settle();
  change('When', '2000-01-01T10:00');
  $('Start').click(); await settle();
  expect($('Error').hidden).toBe(false);
  expect(api.instantStart).not.toHaveBeenCalled();
  const future = new Date(Date.now() + 3_600_000);
  const local = new Date(+future - future.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  change('When', local);
  expect($('Start').textContent).toContain('schedule');
  $('Start').click(); await settle();
  expect(api.instantStart).toHaveBeenCalledWith({ planId: 'proposal', concurrency: 1, notBefore: new Date(local).getTime() });
});

it('never creates a planner when disabled, empty, or over length', async () => {
  const blocked = await setup({ limit: 'Workers unavailable' });
  expect($('Error').textContent).toBe('Workers unavailable');
  blocked.submit();
  expect(blocked.api.instantPlan).not.toHaveBeenCalled();
  blocked.inline.reset();
  const enabled = await setup();
  enabled.submit('   '); enabled.submit('a'.repeat(12_001)); await settle();
  expect(enabled.api.instantPlan).not.toHaveBeenCalled();
  expect($('Error').hidden).toBe(false);
});

it('keeps the normal draft on a start failure and invalidates the plan when its draft changes', async () => {
  const { api, consumed, submit, inline } = await setup();
  submit('Write tests'); await settle();
  api.instantStart.mockRejectedValueOnce(new Error('Unavailable'));
  $('Start').click(); await settle();
  expect($('Error').textContent).toBe('Unavailable');
  expect(consumed).not.toHaveBeenCalled();
  expect(composer().value).toBe('Write tests');
  composer().value = 'Write more tests'; inline.inputChanged();
  expect($('Start').hidden).toBe(true);
  expect($('Tasks').childElementCount).toBe(0);
  submit(); await settle();
  expect(api.instantPlan).toHaveBeenCalledTimes(2);
});

it('routes review, pause, resume and cancel only to the current run', async () => {
  const review = { ...view, tasks: [{ ...task, status: 'review' as const, dispatchId: 'run:t1', report: '<script>no</script>' }] };
  const { api } = await setup({ existing: review });
  expect($('Tasks').querySelector('script')).toBeNull();
  expect($('Tasks').textContent).toContain('<script>no</script>');
  expect($('ReviewNote').hidden).toBe(false);
  expect(api.instantControl).not.toHaveBeenCalled();
  $('Tasks').querySelector<HTMLButtonElement>('[data-action="accept-result"]')!.click(); await settle();
  expect(api.instantControl).toHaveBeenCalledWith({ runId: 'run', action: 'accept-result', dispatchId: 'run:t1' });
  api.instantControl.mockResolvedValueOnce(await ok({ ...view, status: 'paused' }));
  $('Pause').click(); await settle();
  expect(api.instantControl).toHaveBeenLastCalledWith({ runId: 'run', action: 'pause' });
  expect($('Pause').textContent).toBe('Resume');
  $('Pause').click(); await settle();
  expect(api.instantControl).toHaveBeenLastCalledWith({ runId: 'run', action: 'resume' });
  api.instantControl.mockResolvedValueOnce(await ok({ ...view, status: 'cancelled' }));
  $('Cancel').click(); await settle();
  expect(api.instantControl).toHaveBeenLastCalledWith({ runId: 'run', action: 'cancel' });
  $('New').click();
  expect($('Draft').hidden).toBe(false);
});

it('ignores a proposal for a chat left while planning, even after returning', async () => {
  const { api, inline, submit } = await setup();
  let resolve!: (value: Awaited<ReturnType<typeof api.instantPlan>>) => void;
  api.instantPlan.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  submit();
  inline.select('session-two', null); await settle();
  expect($('Panel').hidden).toBe(true);
  inline.select(scope.sessionId, scope.projectId); inline.arm(); await settle();
  resolve(await ok(plan)); await settle();
  expect($('Start').hidden).toBe(true);
  expect($('Tasks').textContent).toBe('');
});

it('does not expose tasks or prime summary from a moved project but permits cancellation', async () => {
  const { api } = await setup({ existing: { ...view, status: 'paused', projectId: 'old', stale: true, primeSummary: 'private' } });
  expect($('Tasks').textContent).toBe('');
  expect($('Prime').hidden).toBe(true);
  expect($('Pause').hidden).toBe(true);
  expect($('Cancel').hidden).toBe(false);
  $('Cancel').click(); await settle();
  expect(api.instantControl).toHaveBeenCalledWith({ runId: 'run', action: 'cancel' });
});

it('plans from New Chat without listing targets, adopts only the approved new session, and keeps inline controls mounted', async () => {
  const { api, submit, bound, consumed } = await setup({ fresh: true });
  expect(api.instantStatus).not.toHaveBeenCalled();
  submit(); await settle();
  expect(api.instantPlan).toHaveBeenCalledWith({ sessionId: null, projectId: scope.projectId, idea: 'Improve tests', concurrency: 2 });
  expect($('Start').disabled).toBe(false);
  expect($('SetupNote').hidden).toBe(false);
  expect($('SetupNote').textContent).toContain('one setup message now');
  expect($('NextTime').textContent).toBe('After approval');
  let resolve!: (value: Awaited<ReturnType<typeof api.instantStart>>) => void;
  api.instantStart.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  $('Start').click(); $('Start').click(); await settle();
  expect($('Status').textContent).toBe('Starting…');
  expect($('Start').disabled).toBe(true);
  expect($<HTMLInputElement>('When').disabled).toBe(true);
  expect(api.instantStart).toHaveBeenCalledExactlyOnceWith({ planId: 'proposal', concurrency: 2 });
  expect(consumed).not.toHaveBeenCalled();
  resolve(await ok(view)); await settle();
  expect(bound).toHaveBeenCalledExactlyOnceWith(scope.sessionId);
  expect(consumed).toHaveBeenCalledTimes(1);
  expect($('Panel').hidden).toBe(false);
  expect($('Pause').hidden).toBe(false);
  expect(api.instantStatus).not.toHaveBeenCalled();
});

it('never changes the selected chat on a late New Chat approval receipt', async () => {
  const { api, inline, submit, bound, consumed } = await setup({ fresh: true });
  submit(); await settle();
  let resolve!: (value: Awaited<ReturnType<typeof api.instantStart>>) => void;
  api.instantStart.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  $('Start').click();
  inline.select('different-chat', scope.projectId); await settle();
  resolve(await ok(view)); await settle();
  expect(bound).not.toHaveBeenCalled();
  expect(consumed).not.toHaveBeenCalled();
  expect($('Panel').hidden).toBe(true);
});

it('does not adopt a cross-project receipt or clear its draft', async () => {
  const { api, submit, bound, consumed } = await setup({ fresh: true });
  api.instantStart.mockResolvedValueOnce(await ok({ ...view, projectId: 'wrong-project' }));
  submit(); await settle(); $('Start').click(); await settle();
  expect(bound).not.toHaveBeenCalled();
  expect(consumed).not.toHaveBeenCalled();
  expect($('Error').textContent).toBe('Operation failed');
});

it('keeps polling for an advisory prime summary after the worker plan completes', async () => {
  vi.useFakeTimers();
  const { api } = await setup({ existing: { ...view, status: 'completed', primeReviewState: 'submitted' } });
  expect($('PrimeText').textContent).toContain('Waiting');
  expect($('New').hidden).toBe(true);
  api.instantStatus.mockResolvedValueOnce(await ok({ ...view, status: 'completed', primeReviewState: 'complete', primeSummary: '<img src=x>' }));
  await vi.advanceTimersByTimeAsync(2100);
  expect($('PrimeTitle').textContent).toContain('advisory');
  expect($('Prime').querySelector('img')).toBeNull();
  expect($('PrimeText').textContent).toBe('<img src=x>');
  expect($('New').hidden).toBe(false);
});
