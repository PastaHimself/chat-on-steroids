import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type { InstantComposerReply, InstantControlRequest, InstantDraftRequest, InstantStartRequest, InstantView } from '../src/main/instant-controller.js';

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
  let listener: ((sessionId: string) => void) | undefined;
  const api = {
    instantHistory: vi.fn((_id: string) => ok(existing ? [existing] : [])),
    onInstantChange: vi.fn((cb: (id: string) => void) => { listener = cb; return () => { listener = undefined; }; }),
    instantStatus: vi.fn((_id: string) => ok(existing)),
    instantPlan: vi.fn((_request: InstantDraftRequest) => ok<InstantComposerReply>(plan)),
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
  return { api, inline, consumed, bound, submit, owned, changed: (id: string) => listener?.(id) };
}

it('uses the existing composer and the conversation transcript, not the dock, renders actual task and schedule details, and requires one explicit start', async () => {
  const { api, consumed, submit } = await setup();
  expect(api.instantStatus).toHaveBeenCalledWith(scope.sessionId);
  expect(api.instantPlan).not.toHaveBeenCalled();
  expect($('Panel').closest('#composerDock')).toBeNull();
  expect($('Panel').closest('#timelineContent')).not.toBeNull();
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
  expect($('Tasks').textContent).toContain('After step: 1');
  expect($('Tasks').textContent).not.toContain('You review this result.');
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

it('shows a clarification inline without exposing plan or worker controls', async () => {
  const { api, inline, consumed, submit } = await setup();
  const text = '<img src=x onerror=alert()> Plain text only.';
  api.instantPlan.mockImplementationOnce(() => ok({ kind: 'clarification', text }));
  submit(); await settle();
  expect($('Message').hidden).toBe(false);
  expect($('Message').textContent).toBe(text);
  expect($('Message').querySelector('img')).toBeNull();
  expect($('Start').hidden).toBe(true);
  expect($('Next').hidden).toBe(true);
  expect($('Schedule').hidden).toBe(true);
  expect($('Error').hidden).toBe(true);
  expect(api.instantStart).not.toHaveBeenCalled();
  expect(consumed).not.toHaveBeenCalled();
  composer().value += ' changed';
  inline.inputChanged();
  expect($('Message').hidden).toBe(true);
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

it('refreshes only when the selected chat changes, not on a timer; places the final answer in the normal transcript safely', async () => {
  vi.useFakeTimers();
  const { api, inline, changed } = await setup({ existing: { ...view, status: 'completed', primeReviewState: 'submitted' } });
  expect($('PrimeText').textContent).toContain('Waiting');
  expect($('New').hidden).toBe(true);
  await vi.advanceTimersByTimeAsync(180_000);
  changed('unrelated'); await settle();
  expect(api.instantStatus).toHaveBeenCalledTimes(1);
  const completed = { ...view, status: 'completed' as const, primeReviewState: 'complete' as const, primeSummary: '<img src=x>' };
  api.instantStatus.mockResolvedValueOnce(await ok(completed));
  api.instantHistory.mockResolvedValueOnce(await ok([completed]));
  changed(scope.sessionId); await settle();
  expect($('Panel').hidden).toBe(true);
  const messages = inline.records(scope.sessionId);
  expect(messages).toHaveLength(2);
  expect(messages[1]!.row.querySelector('img')).toBeNull();
  expect(messages[1]!.row.querySelector('.said .msg')?.textContent).toBe('<img src=x>');
  expect(inline.records('different-chat')).toHaveLength(0);
  expect(api.instantControl).not.toHaveBeenCalled();
  expect(api.instantPlan).not.toHaveBeenCalled();
});

it('Prime-reviewed tasks never offer human acceptance; showing a correction does not expose a worker report', async () => {
  const review = { ...view, primeReviewed: true as const, tasks: [{ ...task, status: 'review' as const,
    workerId: 'worker-2', reviewState: 'submitted' as const, dispatchId: 'run:t1', report: 'private long report',
    attempt: 2, feedback: '<script>Fix the empty list</script>', previousReport: 'earlier report' }] };
  const { api } = await setup({ existing: review });
  expect($('Tasks').textContent).toContain('Prime is checking');
  expect($('Tasks').textContent).toContain('Fix the empty list');
  expect($('Tasks').querySelector('script')).toBeNull();
  expect($('Tasks').querySelector('button')).toBeNull();
  expect($('Tasks').textContent).not.toContain('private long report');
  expect(api.instantControl).not.toHaveBeenCalled();
});

it('coalesces late revisions during a read without losing the last invalidation', async () => {
  const { api, changed } = await setup({ existing: view });
  let resolve!: (value: Awaited<ReturnType<typeof api.instantStatus>>) => void;
  api.instantStatus.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  changed(scope.sessionId);
  changed(scope.sessionId); changed(scope.sessionId);
  expect(api.instantStatus).toHaveBeenCalledTimes(2);
  resolve(await ok(view)); await settle();
  expect(api.instantStatus).toHaveBeenCalledTimes(3);
});

it('loads more than one finished answer from the ledger, without crossing project or session boundaries', async () => {
  const { inline, api, changed } = await setup({ existing: view });
  const result = (runId: string, at: number) => ({ ...view, runId, status: 'completed' as const,
    notBefore: at, primeSummary: 'Result ' + runId });
  const old = result('old', 20), newer = result('new', 40);
  api.instantStatus.mockResolvedValueOnce(await ok(newer));
  api.instantHistory.mockResolvedValueOnce(await ok([old, newer, { ...old, runId: 'wrong', projectId: 'another-project' }]));
  changed(scope.sessionId); await settle();
  const records = inline.records(scope.sessionId);
  const { mergeInstantMessages } = await import('../src/renderer/instant-inline.js');
  const native = document.createElement('div'); native.textContent = 'ordinary user turn';
  const timeline = document.getElementById('timeline')!;
  timeline.replaceChildren(...mergeInstantMessages([native], records, () => 30));
  expect(timeline.children[1]?.textContent).toContain('Result old');
  expect(timeline.children[2]).toBe(native);
  expect(timeline.lastElementChild?.textContent).toContain('Result new');
  expect(timeline.textContent).not.toContain('wrong');
  expect(timeline.querySelectorAll('.instant-local-message')).toHaveLength(4);
  expect(inline.records(scope.sessionId)[0]!.row).toBe(records[0]!.row);
});

it('allows a user to verify an action only after the backend explicitly requests manual inspection', async () => {
  const review = { ...view, primeReviewed: true as const, tasks: [{ ...task, status: 'review' as const,
    workerId: 'worker-2', reviewState: 'manual' as const, reviewReason: 'Check the artifact', dispatchId: 'run:t1',
    report: 'RESULT: INSTANT_DONE run:t1\nCHANGES: artifact A\nVALIDATION: compare A\nBLOCKERS: none' }] };
  const { api } = await setup({ existing: review });
  expect($('Tasks').textContent).toContain('Check the artifact');
  expect($('Tasks').textContent).toContain('artifact A');
  expect($('Tasks').textContent).not.toContain('INSTANT_DONE');
  expect($('PlanDetails').hidden).toBe(false);
  $('Tasks').querySelector<HTMLButtonElement>('[data-action="accept-result"]')!.click(); await settle();
  expect(api.instantControl).toHaveBeenLastCalledWith({ runId: view.runId, action: 'accept-result', dispatchId: 'run:t1' });
});

it.each(['blocked', 'completed'] as const)('shows accepted work in the chat if a %s run has no final synthesis', async status => {
  const viewWithResults: InstantView = { ...view, primeReviewed: true, status, primeReviewState: 'unavailable', tasks: [
    { ...task, status: 'passed', dispatchId: 'run:t1', report: 'RESULT: INSTANT_DONE run:t1\nCHANGES: Answer A\nVALIDATION: count is 4\nBLOCKERS: none' },
    ...(status === 'blocked' ? [{ ...task, id: 't2', status: 'blocked' as const, note: 'Missing permission' }] : [])
  ] };
  const { inline } = await setup({ existing: viewWithResults });
  const rows = inline.records(scope.sessionId).map(item => item.row.textContent).join('\n');
  expect(rows).toContain('Accepted worker answer');
  expect(rows).toContain('Answer A');
  expect(rows).toContain('Checked: count is 4');
  expect(rows).not.toContain('INSTANT_DONE');
  if (status === 'blocked') expect(rows).toContain('Missing permission');
});

it('keeps accepted worker answers visible during and after Prime synthesis', async () => {
  const pending: InstantView = { ...view, status: 'completed', primeReviewState: 'submitted', tasks: [
    { ...task, status: 'passed', dispatchId: 'run:t1', report: 'RESULT: INSTANT_DONE run:t1\nCHANGES: Interim visible answer\nVALIDATION: confirmed locally\nBLOCKERS: none' }
  ] };
  const { inline, api, changed } = await setup({ existing: pending });
  expect(inline.records(scope.sessionId).at(-1)?.row.textContent).toContain('Accepted worker answer');
  expect(inline.records(scope.sessionId).at(-1)?.row.textContent).toContain('Interim visible answer');
  const complete: InstantView = { ...pending, primeReviewState: 'complete', primeSummary: 'The final Prime answer.' };
  api.instantStatus.mockResolvedValueOnce(await ok(complete));
  api.instantHistory.mockResolvedValueOnce(await ok([complete]));
  changed(scope.sessionId); await settle();
  const rows = inline.records(scope.sessionId).map(item=>item.row.textContent).join(' ');
  expect(rows).toContain('The final Prime answer.');
  expect(rows).toContain('Interim visible answer');
});

it('shows accepted work and its caveat in the originating chat while other tasks run', async () => {
  const running: InstantView = { ...view, status: 'running', createdAt: 10, updatedAt: 30, tasks: [
    { ...task, status: 'passed', acceptedAt: 20, dispatchId: 'run:t1',
      report: 'RESULT: INSTANT_DONE run:t1\nCHANGES: Finding\nVALIDATION: inspected\nBLOCKERS: none for inspection; runtime remains untested.' },
    { ...task, id: 't2', status: 'running', dispatchId: 'run:t2' }
  ] };
  const { inline, api, changed } = await setup({ existing: running });
  const answer = inline.records(scope.sessionId).find(item => item.row.textContent?.includes('Accepted worker answer'))!;
  expect(answer.at).toBe(20);
  expect(answer.row.textContent).toContain('runtime remains untested');
  expect(inline.records('different-chat')).toHaveLength(0);
  const updated = { ...running, updatedAt: 90 };
  api.instantStatus.mockResolvedValueOnce(await ok(updated));
  api.instantHistory.mockResolvedValueOnce(await ok([updated]));
  changed(scope.sessionId); await settle();
  expect(inline.records(scope.sessionId).find(item => item.row.textContent?.includes('Accepted worker answer'))?.at).toBe(20);
});

it.each(['prime', 'worker'] as const)('formats a %s answer with spacing and a safe comparison table', async source => {
  const answer = 'Try the Vienna Game.\n\n## Why it fits\n- Easy development\n- Clear plans\n\n| Side | Opening |\n| --- | --- |\n| White | Vienna |\n\n<img src=x onerror=alert()> literal text';
  const base: InstantView = { ...view, status: 'completed', primeReviewState: 'unavailable', tasks: [
    { ...task, status: 'passed', dispatchId: 'run:t1',
      report: 'RESULT: INSTANT_DONE run:t1\nCHANGES: ANSWER_JSON ' + JSON.stringify(answer) + '\nVALIDATION: opening checked\nBLOCKERS: none' }
  ] };
  const { inline } = await setup({ existing: source === 'prime' ? { ...base, primeSummary: answer } : base });
  const result = inline.records(scope.sessionId).at(-1)?.row;
  expect(result?.querySelector('h4')?.textContent).toBe('Why it fits');
  expect(result?.querySelectorAll('li')).toHaveLength(2);
  expect(result?.querySelector('th')?.textContent).toBe('Side');
  expect(result?.querySelector('tbody td')?.textContent).toBe('White');
  expect(result?.querySelector('img')).toBeNull();
  expect(result?.textContent).toContain('<img src=x');
  expect(result?.textContent).not.toContain('ANSWER_JSON');
});

it('recovers a fast completion delivered before its New Chat Start receipt without reading any other chat', async () => {
  const { api, inline, changed, submit } = await setup({ fresh: true });
  submit(); await settle();
  let resolve!: (value: Awaited<ReturnType<typeof api.instantStart>>) => void;
  api.instantStart.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  $('Start').click();
  changed('other'); changed(scope.sessionId); await settle();
  expect(api.instantStatus).not.toHaveBeenCalled();
  const finished = { ...view, status: 'completed' as const, primeReviewState: 'complete' as const, primeSummary: 'Fast answer' };
  api.instantHistory.mockResolvedValueOnce(await ok([finished]));
  api.instantStatus.mockResolvedValueOnce(await ok(finished));
  resolve(await ok(view)); await settle();
  expect(api.instantStatus).toHaveBeenCalledExactlyOnceWith(scope.sessionId);
  expect(inline.records(scope.sessionId).at(-1)?.row.textContent).toContain('Fast answer');
});
