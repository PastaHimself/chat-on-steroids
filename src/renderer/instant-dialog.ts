import type { AppApi } from '../preload/index.js';
import type { InstantControlRequest, InstantDraftView, InstantView } from '../main/instant-controller.js';
import type { InstantTask } from '../shared/instant-plan.js';
import type { InstantQueueTask } from '../shared/instant-queue.js';
import { $, el } from './dom.js';
import { currentLanguage, onLanguageChange, t, tn } from './i18n.js';

type InstantApi = Pick<AppApi, 'instantPlan' | 'instantStart' | 'instantStatus' | 'instantControl'>;
type Scope = { sessionId: string; projectId: string | null };
type Source = { idea: string; consumed: () => void };
const terminal = (run: InstantView) => run.status === 'cancelled' || run.status === 'completed';

function progress(run: InstantView): string {
  if (run.stale) return terminal(run) ? t('cancelled') : t('Paused');
  const count = run.tasks.filter(task => task.status === 'passed').length;
  const state = run.status === 'running'
    ? run.notBefore > Date.now() ? t('Scheduled {0}', [new Date(run.notBefore).toLocaleString(currentLanguage())])
      : run.tasks.some(task => task.status === 'review') ? t('Waiting for you') : t('In progress')
    : { paused: t('Paused'), completed: t('Completed'), blocked: t('Blocked'),
      cancelled: t('cancelled'), approval: t('Needs approval') }[run.status];
  return [state, t('{0} / {1} completed', [count, run.tasks.length]), tn('{0} worker', '{0} workers', run.maxWorkers)].join(' · ');
}

/**
 * The renderer owns the draft and reads the selected chat's run. It never schedules a
 * worker message or infers completion. Closing the dialog leaves a compact dock row;
 * main keeps running without a mounted UI. Every mutation names the reviewed plan/run.
 */
export function initInstantDialog(api: InstantApi, limit: () => number | string) {
  const dialog = $<HTMLDialogElement>('instantDialog');
  const idea = $<HTMLTextAreaElement>('instantIdea');
  const workers = $<HTMLSelectElement>('instantWorkers');
  const when = $<HTMLInputElement>('instantWhen');
  const list = $('instantTasks');
  const error = $('instantError');
  const line = $('instantLine');
  const button = (id: string) => $<HTMLButtonElement>('instant' + id);
  const create = button('Create'), start = button('Start'), back = button('Back');
  const pause = button('Pause'), cancel = button('Cancel'), retry = button('Retry');
  let scope: Scope | null = null, source: Source | null = null;
  let plan: InstantDraftView | null = null, run: InstantView | null = null;
  let busy: 'read' | 'plan' | 'start' | 'control' | null = null;
  let needsRefresh = false;
  let timer: number | undefined, revision = 0, rendered = '';
  const countLimit = () => {
    const capacity = limit();
    return typeof capacity === 'number' ? Math.min(8, capacity) : 0;
  };
  const showError = (reason = '') => { error.hidden = !reason; error.textContent = reason; };
  const clearTimer = () => { window.clearTimeout(timer); timer = undefined; };
  const close = () => {
    if (!dialog.open) return;
    if (run && terminal(run)) line.hidden = true;
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
  };

  function taskRow(task: InstantTask | InstantQueueTask, reviewedRun?: string) {
    const row = el('li');
    const heading = el('div', 'instant-heading');
    heading.append(el('strong', '', task.id));
    if ('status' in task) {
      row.dataset.state = task.status;
      heading.append(el('span', '', {
        pending: t('Pending'), running: t('In progress'), review: t('Waiting for you'),
        blocked: t('Blocked'), passed: t('Completed'), cancelled: t('cancelled')
      }[task.status]));
      // Only a broker slot is user-facing; never surface the queue's provisional claim identity.
      if (task.workerId && /^worker-[0-9]+$/.test(task.workerId)) heading.append(el('small', '', task.workerId));
    }
    const text = el('div', 'instant-task-text', task.task);
    text.dir = 'auto';
    row.append(heading, text);
    if (task.dependsOn.length) row.append(el('small', '', t('After: {0}', [task.dependsOn.join(', ')])));
    row.append(el('small', 'instant-task-text', t('Check: {0}', [task.verify])));
    row.append(el('small', '', task.resultFormat === 'json-object'
      ? t('Automatic check: JSON format only, not accuracy.') : t('You review this result.')));
    if ('status' in task) {
      if (task.report) {
        const report = el('div', 'instant-task-text instant-report', task.report);
        report.dir = 'auto'; row.append(report);
      }
      if (task.note) row.append(el('small', 'instant-task-text', task.note));
      if (task.status === 'review' && task.dispatchId && reviewedRun) {
        const buttons = el('div', 'instant-review');
        for (const action of ['reject-result', 'accept-result'] as const) {
          const btn = el('button', action === 'accept-result' ? 'btn btn-solid' : 'btn',
            action === 'accept-result' ? t('Accept result') : t('Reject result')) as HTMLButtonElement;
          btn.type = 'button'; btn.dataset.action = action;
          btn.onclick = () => {
            if (run?.runId === reviewedRun && btn.isConnected) void control({ runId: reviewedRun, action, dispatchId: task.dispatchId });
          };
          buttons.append(btn);
        }
        row.append(buttons);
      }
    }
    return row;
  }

  function paint() {
    const state = run ? progress(run) : plan ? t('Plan ready') + ' · ' + plan.workerModel
      : busy === 'plan' ? t('Creating plan…') : busy === 'read' ? t('Loading…') : '';
    const drafting = !run && !needsRefresh && busy !== 'read';
    const active = run && !terminal(run);
    const review = run && active && !run.stale && run.status !== 'blocked' && run.tasks.some(task => task.status === 'review');
    const available = countLimit();
    const enabled = available > 0 && Number(workers.value) >= 1 && Number(workers.value) <= available;
    // Keep the live regions quiet on an unchanged poll.
    if ($('instantStatus').textContent !== state) $('instantStatus').textContent = state;
    $('instantMessage').hidden = !run?.message;
    $('instantMessage').textContent = run?.message ?? '';
    $('instantDraft').hidden = !drafting;
    $('instantStopNote').hidden = !active;
    $('instantReviewNote').hidden = !review;
    line.hidden = !run && !plan && busy !== 'plan' && !needsRefresh;
    const summary = t('Instant') + ' · ' + (needsRefresh ? t('Retry') : state);
    if ($('instantLineText').textContent !== summary) $('instantLineText').textContent = summary;
    idea.readOnly = !!plan || !!busy;
    workers.disabled = !available || !!plan || !!busy;
    when.disabled = !!busy;
    const controlsBlocked = !!busy || needsRefresh;
    create.hidden = !drafting || !!plan;
    create.disabled = controlsBlocked || !enabled || !idea.value.trim();
    back.hidden = start.hidden = !drafting || !plan;
    back.disabled = !!busy;
    start.disabled = controlsBlocked || !enabled;
    start.textContent = when.value ? t('Approve and schedule') : t('Approve and start');
    retry.hidden = !needsRefresh;
    retry.disabled = !!busy;
    button('New').hidden = !run || !terminal(run) || needsRefresh;
    cancel.hidden = !active;
    pause.hidden = !run || run.stale === true || (run.status !== 'running' && run.status !== 'paused');
    pause.textContent = run?.status === 'paused' ? t('Resume') : t('Pause');
    pause.disabled = cancel.disabled = controlsBlocked;
    const tasks = run?.tasks ?? plan?.tasks ?? [];
    // Preserve keyboard focus and the reader's scroll position between identical status polls.
    const key = JSON.stringify([run?.runId, review, tasks]);
    if (key !== rendered) {
      rendered = key;
      list.hidden = !tasks.length;
      list.replaceChildren(...tasks.map(task => taskRow(task, review ? run?.runId : undefined)));
    }
    for (const btn of list.querySelectorAll('button')) btn.disabled = controlsBlocked;
    if (drafting && !enabled && error.hidden) {
      const problem = limit();
      showError(typeof problem === 'string' ? problem : t('Sub-agents are off'));
    }
  }

  function prepare(next: Source | null) {
    source = next; plan = null; run = null;
    idea.value = next?.idea ?? ''; when.value = '';
    const cap = countLimit();
    workers.replaceChildren(...Array.from({ length: cap }, (_, i) => el('option', '', String(i + 1))));
    workers.value = String(Math.min(cap, 2));
    $('instantZone').textContent = t("Times are this computer's ({0}).", [Intl.DateTimeFormat().resolvedOptions().timeZone]);
    showError(); paint();
  }

  function scheduleRead() {
    clearTimer();
    if (run && !terminal(run) && !run.stale && !needsRefresh && !busy) {
      // Main has the only wake clock. A scheduled or paused queue needs infrequent reads.
      const wait = run.status === 'running' ? Math.min(30_000, Math.max(2_000, run.notBefore - Date.now())) : 10_000;
      timer = window.setTimeout(() => void read(true), wait);
    }
  }

  function accept(view: InstantView) {
    if (!scope || scope.sessionId !== view.sessionId || (!view.stale && scope.projectId !== view.projectId)) throw new Error(t('Operation failed'));
    if (view.stale) view = { ...view, tasks: [] };
    run = view; plan = null;
  }

  async function read(background = false) {
    if (!scope || busy) return;
    clearTimer();
    const ticket = ++revision;
    if (!background) { busy = 'read'; showError(); paint(); }
    try {
      const reply = await api.instantStatus(scope.sessionId);
      if (ticket !== revision) return;
      if (!reply.ok) throw new Error(t(reply.error));
      if (reply.data) accept(reply.data);
      else run = null;
      needsRefresh = false;
    } catch (failure) {
      if (ticket !== revision) return;
      needsRefresh = true;
      showError(failure instanceof Error ? failure.message : t('Operation failed'));
    } finally {
      if (ticket === revision) {
        busy = null; paint(); scheduleRead();
        if (!background && dialog.open && !run && !plan && !needsRefresh) idea.focus();
      }
    }
  }

  async function mutate(mode: 'plan' | 'start' | 'control', operation: () => Promise<InstantDraftView | InstantView>) {
    if (busy || needsRefresh || !scope) return;
    clearTimer();
    const ticket = ++revision;
    busy = mode; showError(); paint();
    try {
      const value = await operation();
      if (ticket !== revision) return;
      if ('planId' in value) plan = value;
      else {
        accept(value);
        if (mode === 'start') { source?.consumed(); source = null; }
      }
    } catch (failure) {
      if (ticket !== revision) return;
      showError(failure instanceof Error ? failure.message : t('Operation failed'));
    } finally {
      if (ticket === revision) {
        busy = null; paint(); scheduleRead();
        if (dialog.open && plan && mode === 'plan') list.scrollIntoView?.({ block: 'nearest' });
      }
    }
  }

  function control(request: InstantControlRequest) {
    return mutate('control', async () => {
      const reply = await api.instantControl(request);
      if (!reply.ok) throw new Error(t(reply.error));
      return reply.data;
    });
  }

  create.onclick = () => {
    const text = idea.value.trim(), concurrency = Number(workers.value);
    if (!scope || !text || plan || run || concurrency < 1 || concurrency > countLimit()) return;
    if (text.length > 12_000) { showError(t('Shorten the task to 12,000 characters or fewer.')); return; }
    const request = { ...scope, idea: text, concurrency };
    void mutate('plan', async () => {
      const reply = await api.instantPlan(request);
      if (!reply.ok) throw new Error(t(reply.error));
      return reply.data;
    });
  };
  start.onclick = () => {
    if (!plan || run) return;
    const ms = when.value ? new Date(when.value).getTime() : undefined;
    if (when.validity.badInput || (ms !== undefined && (!Number.isFinite(ms) || ms <= Date.now() || ms > Date.now() + 86_400_000))) {
      showError(t('Choose a start time within the next 24 hours.')); when.focus(); return;
    }
    const request = { planId: plan.planId, concurrency: Number(workers.value), ...(ms === undefined ? {} : { notBefore: ms }) };
    void mutate('start', async () => {
      const reply = await api.instantStart(request);
      if (!reply.ok) throw new Error(t(reply.error));
      return reply.data;
    });
  };
  pause.onclick = () => { if (run && !run.stale) void control({ runId: run.runId, action: run.status === 'paused' ? 'resume' : 'pause' }); };
  cancel.onclick = () => { if (run) void control({ runId: run.runId, action: 'cancel' }); };
  back.onclick = () => { plan = null; showError(); paint(); idea.focus(); };
  button('New').onclick = () => { prepare(null); idea.focus(); };
  retry.onclick = () => void read();
  idea.oninput = () => { if (!busy && !plan) { showError(); paint(); } };
  when.oninput = () => { if (!busy) { showError(); paint(); } };
  button('Close').onclick = close;
  dialog.oncancel = event => { event.preventDefault(); close(); };
  function reveal() {
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    }
    if (!plan && !run) idea.focus();
  }
  button('Open').onclick = reveal;

  function select(sessionId: string | null, projectId: string | null) {
    if ((scope?.sessionId ?? null) === sessionId && (!sessionId || scope?.projectId === projectId)) return;
    ++revision; clearTimer(); close();
    scope = sessionId ? { sessionId, projectId } : null;
    busy = null; needsRefresh = false;
    prepare(null);
    if (scope) void read();
  }
  onLanguageChange(() => { rendered = ''; paint(); });
  window.addEventListener('beforeunload', () => { ++revision; clearTimer(); }, { once: true });
  return {
    select,
    open(sessionId: string, projectId: string | null, next: Source) {
      select(sessionId, projectId);
      if (!busy && !needsRefresh && (!run || terminal(run)) && (!plan || source?.idea !== next.idea)) prepare(next);
      else if (busy === 'read') prepare(next);
      reveal();
    }
  };
}
