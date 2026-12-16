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
afterEach(() => dom.window.close());
const $ = <T extends HTMLElement = HTMLButtonElement>(id: string) => document.getElementById('instant' + id) as T;
const ok = <T>(data: T) => Promise.resolve({ ok: true as const, data });
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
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

async function setup({ existing = null, limit = 5 }: { existing?: InstantView | null; limit?: number | string } = {}) {
  const { initInstantDialog } = await import('../src/renderer/instant-dialog.js');
  const api = {
    instantStatus: vi.fn((_id: string) => ok(existing)),
    instantPlan: vi.fn((_request: InstantDraftRequest) => ok(plan)),
    instantStart: vi.fn((_request: InstantStartRequest) => ok(view)),
    instantControl: vi.fn((_request: InstantControlRequest) => ok(view))
  };
  const consumed = vi.fn();
  const dialog = initInstantDialog(api, () => limit);
  const open = async () => { dialog.open(scope.sessionId, scope.projectId, { idea: 'Improve tests', consumed }); await settle(); };
  await open();
  return { api, dialog, open, consumed };
}

it('previews an explicit proposal, safely renders checks and dependencies, and starts only once using its opaque id', async () => {
  const { api, consumed } = await setup();
  expect(api.instantStatus).toHaveBeenCalledWith(scope.sessionId);
  expect(api.instantPlan).not.toHaveBeenCalled();
  expect(document.getElementById('instantWorkers')).toBeNull();
  expect($('Next').hidden).toBe(true);
  $('Create').click(); $('Create').click(); await settle();
  expect(api.instantPlan).toHaveBeenCalledTimes(1);
  expect(api.instantPlan).toHaveBeenCalledWith({ ...scope, idea: 'Improve tests', concurrency: 5 });
  expect($('Tasks').querySelector('img')).toBeNull();
  expect($('Tasks').textContent).toContain(task.task);
  expect($('Tasks').textContent).toContain(task.verify);
  expect($('Tasks').textContent).toContain('After: t1');
  expect($('Tasks').textContent).toContain('JSON format only');
  expect($('Tasks').textContent).toContain('You review this result.');
  expect($('Status').textContent).toContain('test-instant');
  expect($('Next').hidden).toBe(false);
  expect($('NextText').textContent).toBe(task.task);
  expect($('NextTime').textContent).toBe('After approval');
  expect(api.instantStart).not.toHaveBeenCalled();
  expect(consumed).not.toHaveBeenCalled();
  $('Close').click(); expect($('Line').hidden).toBe(false);
  $('Open').click(); $('Start').click(); $('Start').click(); await settle();
  expect(api.instantStart).toHaveBeenCalledTimes(1);
  expect(api.instantStart).toHaveBeenCalledWith({ planId: 'proposal', concurrency: 5 });
  expect(consumed).toHaveBeenCalledTimes(1);
  expect($('Tasks').textContent).not.toContain('private-slot-id');
  expect($('Start').hidden).toBe(true);
});

it('limits workers to the configured cap and rejects invalid schedules before handing off epoch milliseconds', async () => {
  const { api } = await setup({ limit: 1 });
  expect($('Schedule').hidden).toBe(true);
  $('Create').click(); await settle();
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

it('does not spin up a planner when disabled, empty or over length', async () => {
  const { api } = await setup({ limit: 'Workers unavailable' });
  expect($('Error').textContent).toBe('Workers unavailable');
  expect($('Create').disabled).toBe(true);
  $('Create').click();
  expect(api.instantPlan).not.toHaveBeenCalled();
});

it('keeps the draft on a start failure and requires a fresh plan after edits', async () => {
  const { api, consumed } = await setup();
  change('Idea', '   '); expect($('Create').disabled).toBe(true);
  change('Idea', 'a'.repeat(12_001)); $('Create').click(); await settle();
  expect(api.instantPlan).not.toHaveBeenCalled();
  change('Idea', 'Write tests'); $('Create').click(); await settle();
  api.instantStart.mockRejectedValueOnce(new Error('Unavailable'));
  $('Start').click(); await settle();
  expect($('Error').textContent).toBe('Unavailable');
  expect(consumed).not.toHaveBeenCalled();
  expect($('Idea').value).toBe('Write tests');
  $('Back').click(); change('Idea', 'Write more tests');
  expect($('Start').hidden).toBe(true);
  expect($('Tasks').childElementCount).toBe(0);
  $('Create').click(); await settle();
  expect(api.instantPlan).toHaveBeenCalledTimes(2);
});

it('routes review, pause, resume and cancel only to the current run, never merely by opening or closing it', async () => {
  const review = { ...view, tasks: [{ ...task, status: 'review' as const, dispatchId: 'run:t1', report: '<script>no</script>' }] };
  const { api } = await setup({ existing: review });
  expect($('Tasks').querySelector('script')).toBeNull();
  expect($('Tasks').textContent).toContain('<script>no</script>');
  expect($('ReviewNote').hidden).toBe(false);
  $('Close').click(); $('Open').click();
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
  expect($('New').hidden).toBe(false);
  $('New').click();
  expect($('Draft').hidden).toBe(false);
});

it('ignores a proposal for a chat left while planning, even after returning', async () => {
  const { api, dialog, open } = await setup();
  let resolve!: (value: Awaited<ReturnType<typeof api.instantPlan>>) => void;
  api.instantPlan.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  $('Create').click();
  dialog.select('session-two', null); await settle();
  expect($<HTMLDialogElement>('Dialog').open).toBe(false);
  await open();
  resolve(await ok(plan)); await settle();
  expect($('Start').hidden).toBe(true);
  expect($('Tasks').textContent).toBe('');
  expect($('Idea').value).toBe('Improve tests');
});

it('does not expose tasks from a moved project or let the old run be resumed, but permits cancellation', async () => {
  const { api } = await setup({ existing: { ...view, status: 'paused', projectId: 'old', stale: true } });
  expect($('Tasks').textContent).toBe('');
  expect($('Pause').hidden).toBe(true);
  expect($('Cancel').hidden).toBe(false);
  $('Cancel').click(); await settle();
  expect(api.instantControl).toHaveBeenCalledWith({ runId: 'run', action: 'cancel' });
});

it('does not let a late background read undo a pause', async () => {
  let poll!: () => void;
  vi.spyOn(dom.window, 'setTimeout').mockImplementationOnce(callback => { poll = callback as () => void; return 42; });
  const { api } = await setup({ existing: view });
  let resolve!: (value: Awaited<ReturnType<typeof api.instantStatus>>) => void;
  api.instantStatus.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  poll();
  api.instantControl.mockResolvedValueOnce(await ok({ ...view, status: 'paused' }));
  $('Pause').click(); await settle();
  resolve(await ok(view)); await settle();
  expect($('Pause').textContent).toBe('Resume');
});

it('does not retry or release a rejected report, and offers only cancellation on a blocked run', async () => {
  const { api } = await setup({ existing: { ...view, tasks: [{ ...task, status: 'review', dispatchId: 'run:t1', report: 'Review' }] } });
  api.instantControl.mockResolvedValueOnce(await ok({ ...view, status: 'blocked', tasks: [{ ...task, status: 'blocked', note: 'Rejected' }] }));
  $('Tasks').querySelector<HTMLButtonElement>('[data-action="reject-result"]')!.click(); await settle();
  expect(api.instantControl).toHaveBeenCalledWith({ runId: 'run', action: 'reject-result', dispatchId: 'run:t1' });
  expect($('Tasks').querySelector('button')).toBeNull();
  expect($('Pause').hidden).toBe(true);
  expect($('Cancel').hidden).toBe(false);
  expect(api.instantStart).not.toHaveBeenCalled();
});

it('refuses to show results for a different session and requires an explicit retry', async () => {
  const { api } = await setup({ existing: { ...view, sessionId: 'another-chat' } });
  expect($('Retry').hidden).toBe(false);
  expect($('Tasks').textContent).toBe('');
  expect($('Create').hidden).toBe(true);
  api.instantStatus.mockResolvedValueOnce(await ok(null));
  $('Retry').click(); await settle();
  expect($('Create').hidden).toBe(false);
  expect($('Idea').value).toBe('Improve tests');
  expect(api.instantPlan).not.toHaveBeenCalled();
  expect(api.instantStart).not.toHaveBeenCalled();
});

it('lets a blank chat plan first; an exact target is needed only for approval', async () => {
  const { initInstantDialog } = await import('../src/renderer/instant-dialog.js');
  const chat = { id: scope.sessionId, title: '<em>Existing</em>', conversationId: 'original', projectId: scope.projectId, origin: null };
  let candidates = [chat, { ...chat, id: 'no-native-conversation', conversationId: null }];
  const consumed = vi.fn(), bound = vi.fn();
  const api = {
    instantStatus: vi.fn(() => ok(null)), instantPlan: vi.fn(() => ok(plan)),
    instantStart: vi.fn(() => ok(view)), instantControl: vi.fn(() => ok(view))
  };
  const dialog = initInstantDialog(api, () => 2);
  dialog.open(null, scope.projectId, { idea: 'Improve tests', consumed, bound, targets: () => candidates });
  expect($('TargetRow').hidden).toBe(true);
  expect(api.instantStatus).not.toHaveBeenCalled();
  $('Create').click(); await settle();
  expect(api.instantPlan).toHaveBeenCalledWith({ sessionId: null, projectId: scope.projectId, idea: 'Improve tests', concurrency: 2 });
  expect($('NextText').textContent).toBe(task.task);
  const target = $<HTMLSelectElement>('ChatTarget');
  expect(target.querySelector('em')).toBeNull();
  expect([...target.options].map(row => row.value)).toEqual(['', chat.id]);
  expect($('Start').disabled).toBe(true);
  target.value = chat.id;
  target.dispatchEvent(new dom.window.Event('change'));
  candidates = [{ ...chat, conversationId: 'changed' }];
  $('Start').click(); await settle();
  expect(api.instantStart).not.toHaveBeenCalled();
  expect($('Start').disabled).toBe(true);
  target.value = chat.id;
  target.dispatchEvent(new dom.window.Event('change'));
  $('Start').click(); await settle();
  expect(api.instantStart).toHaveBeenCalledWith({ planId: plan.planId, concurrency: 2, bind: { sessionId: chat.id, conversationId: 'changed' } });
  expect(bound).toHaveBeenCalledExactlyOnceWith(chat.id);
  expect(consumed).toHaveBeenCalledOnce();
});
