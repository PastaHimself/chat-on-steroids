import type { AppApi } from '../preload/index.js';
import type { InstantControlRequest, InstantDraftView, InstantView } from '../main/instant-controller.js';
import type { InstantTask } from '../shared/instant-plan.js';
import type { InstantQueueTask } from '../shared/instant-queue.js';
import type { SessionSummary } from '../shared/session.js';
import { $, el } from './dom.js';
import { currentLanguage, onLanguageChange, t, tn } from './i18n.js';

type InstantApi = Pick<AppApi, 'instantPlan' | 'instantStart' | 'instantStatus' | 'instantControl'>;
type Scope = { sessionId: string | null; projectId: string | null };
type Source = {
  idea: string;
  current: () => boolean;
  owned: () => boolean;
  consumed: () => void;
  bound: (sessionId: string) => void | Promise<void>;
};
type Operation = 'read' | 'plan' | 'start' | 'control';
const terminal = (run: InstantView) => run.status === 'cancelled' || run.status === 'completed';
const primePending = (run: InstantView) => run.primeReviewState === 'queued' || run.primeReviewState === 'submitted';

export function instantMainChat(chat: Pick<SessionSummary, 'conversationId' | 'origin' | 'browserRecoveryDismissedAt'>): boolean {
  return !!chat.conversationId && !chat.browserRecoveryDismissedAt &&
    chat.origin?.kind !== 'worker' && chat.origin?.kind !== 'helper';
}

function team(workers: number): string {
  return tn('Instant prime + {0} worker', 'Instant prime + {0} workers', workers);
}

function progress(run: InstantView): string {
  if (run.stale) return terminal(run) ? t('cancelled') : t('Paused');
  const count = run.tasks.filter(task => task.status === 'passed').length;
  const state = run.status === 'running'
    ? run.notBefore > Date.now() ? t('Scheduled {0}', [new Date(run.notBefore).toLocaleString(currentLanguage())])
      : run.tasks.some(task => task.status === 'review') ? t('Waiting for you') : t('In progress')
    : { paused: t('Paused'), completed: t('Completed'), blocked: t('Blocked'),
      cancelled: t('cancelled'), approval: t('Needs approval') }[run.status];
  return [state, t('{0} / {1} completed', [count, run.tasks.length]), team(run.maxWorkers)].join(' · ');
}

/**
 * Instant lives in the current chat's composer dock. Planning and approval
 * use the same draft owner, never a renderer-picked chat or a second textarea.
 */
export function initInstantInline(api: InstantApi, limit: () => number | string, onState: () => void) {
  const panel = $('instantPanel');
  const idea = $<HTMLTextAreaElement>('chatInput');
  const when = $<HTMLInputElement>('instantWhen');
  const list = $('instantTasks');
  const details = $<HTMLDetailsElement>('instantPlanDetails');
  const error = $('instantError');
  const button = (id: string) => $<HTMLButtonElement>('instant' + id);
  const start = button('Start'), back = button('Back');
  const pause = button('Pause'), cancel = button('Cancel'), retry = button('Retry');
  let scope: Scope | null = null, source: Source | null = null;
  let plan: InstantDraftView | null = null, run: InstantView | null = null;
  let busy: Operation | null = null, adoptingNew = false;
  let armed = false, needsRefresh = false, plannedWorkers = 0;
  let timer: number | undefined, revision = 0, rendered = '';
  const countLimit = () => {
    const capacity = limit();
    return typeof capacity === 'number' ? Math.min(8, capacity) : 0;
  };
  const showError = (reason = '') => { error.hidden = !reason; error.textContent = reason; };
  const clearTimer = () => { window.clearTimeout(timer); timer = undefined; };
  const write = (node: HTMLElement, value: string) => { if (node.textContent !== value) node.textContent = value; };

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

  function paintNext() {
    const pending = run?.tasks.filter(task => task.status === 'pending') ?? plan?.tasks ?? [];
    const eligible = run ? pending.find(task => task.dependsOn.every(id =>
      run?.tasks.some(dep => dep.id === id && dep.status === 'passed'))) : pending.find(task => !task.dependsOn.length);
    const next = eligible ?? pending[0];
    const visible = !!next && (!run || (!run.stale && (run.status === 'running' || run.status === 'paused')));
    $('instantNext').hidden = !visible;
    $('instantNextText').textContent = visible ? next?.task ?? '' : '';
    let time = '';
    if (visible && !run) {
      const date = when.value ? new Date(when.value) : null;
      time = date && Number.isFinite(date.getTime()) ? t('Not before {0} (after approval)', [date.toLocaleString(currentLanguage())]) : t('After approval');
    } else if (visible && run) {
      time = run.status === 'paused' ? t('Paused')
        : !eligible ? t('Waiting for earlier tasks')
        : run.notBefore > Date.now() ? t('Not before {0}', [new Date(run.notBefore).toLocaleString(currentLanguage())])
        : t('As soon as a worker is available');
    }
    $('instantNextTime').textContent = time;
  }

  function paint() {
    const state = busy === 'start' ? t('Starting…') : run ? progress(run) : plan ? t('Plan ready') + ' · ' + team(plannedWorkers)
      : busy === 'plan' ? t('Creating plan…')
        : busy === 'read' ? t('Loading…') : '';
    const active = run && !terminal(run);
    const review = run && active && !run.stale && run.status !== 'blocked' && run.tasks.some(task => task.status === 'review');
    const available = countLimit();
    const controlsBlocked = !!busy || needsRefresh;
    panel.hidden = !armed && !run && !needsRefresh;
    paintNext();
    write($('instantStatus'), state);
    $('instantMessage').hidden = !run?.message;
    write($('instantMessage'), run?.message ?? '');
    const prime = !run || run.stale ? '' : run.primeSummary ??
      (primePending(run) ? t('Waiting for the Instant prime to summarize.') :
        run.primeReviewState === 'unavailable' ? t('The Instant prime summary is unavailable.') : '');
    $('instantPrime').hidden = !prime;
    write($('instantPrimeText'), prime);
    $('instantDraft').hidden = !armed || !!plan || !!busy || !!run || needsRefresh;
    $('instantSchedule').hidden = !plan || !!run;
    $('instantSetupNote').hidden = !plan || !!run || scope?.sessionId !== null;
    $('instantReviewNote').hidden = !review;
    when.disabled = !!busy;
    back.hidden = start.hidden = !plan || !!run;
    back.disabled = !!busy;
    start.disabled = controlsBlocked || !available || plannedWorkers !== available || !source?.current();
    start.textContent = when.value ? t('Approve and schedule') : t('Approve and start');
    retry.hidden = !needsRefresh;
    retry.disabled = !!busy;
    button('New').hidden = !run || !terminal(run) || primePending(run) || needsRefresh;
    cancel.hidden = !active;
    pause.hidden = !run || run.stale === true || (run.status !== 'running' && run.status !== 'paused');
    pause.textContent = run?.status === 'paused' ? t('Resume') : t('Pause');
    pause.disabled = cancel.disabled = controlsBlocked;
    const tasks = run?.tasks ?? plan?.tasks ?? [];
    details.hidden = !tasks.length;
    const key = JSON.stringify([run?.runId, review, tasks]);
    if (key !== rendered) {
      rendered = key;
      list.hidden = !tasks.length;
      list.replaceChildren(...tasks.map(task => taskRow(task, review ? run?.runId : undefined)));
      if (review) details.open = true;
    }
    for (const btn of list.querySelectorAll('button')) btn.disabled = controlsBlocked;
    if (armed && plan && available && plannedWorkers !== available && error.hidden) {
      showError(t('The Instant worker limit changed. Edit and create a new plan.'));
    }
    if (armed && !run && !available && error.hidden) {
      const problem = limit();
      showError(typeof problem === 'string' ? problem : t('Sub-agents are off'));
    }
    onState();
  }

  function discardPlan() {
    source = null; plan = null; plannedWorkers = 0;
    when.value = '';
    $<HTMLDetailsElement>('instantSchedule').open = false;
    if (!run) details.open = false;
    showError();
  }

  function scheduleRead() {
    clearTimer();
    if (run && (!terminal(run) || primePending(run)) && !run.stale && !needsRefresh && !busy) {
      // Main owns the wake clock. The dock polls only the selected chat.
      const wait = primePending(run) ? 2_000 : run.status === 'running' ? Math.min(30_000, Math.max(2_000, run.notBefore - Date.now())) : 10_000;
      timer = window.setTimeout(() => void read(true), wait);
    }
  }

  function accept(view: InstantView) {
    if (!scope || scope.sessionId !== view.sessionId || (!view.stale && scope.projectId !== view.projectId)) throw new Error(t('Operation failed'));
    const differentRun = run?.runId !== view.runId;
    run = view.stale ? { ...view, tasks: [] } : view;
    discardPlan();
    if (differentRun && run.tasks.length) details.open = true;
  }

  async function read(background = false) {
    if (!scope?.sessionId || busy) return;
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
      if (ticket === revision) { busy = null; paint(); scheduleRead(); }
    }
  }

  async function mutate(mode: Exclude<Operation, 'read'>, operation: () => Promise<InstantDraftView | InstantView>) {
    if (busy || needsRefresh || !scope) return;
    clearTimer();
    const ticket = ++revision;
    const started = source;
    const beganNew = scope.sessionId === null;
    busy = mode; showError(); paint();
    try {
      const value = await operation();
      if (ticket !== revision) return;
      if ('planId' in value) {
        if (!source?.current()) { discardPlan(); return; }
        plan = value;
        details.open = true;
      } else {
        if (mode === 'start' && beganNew) {
          if (!started?.owned() || !value.sessionId || value.stale || value.projectId !== scope?.projectId) throw new Error(t('Operation failed'));
          scope = { sessionId: value.sessionId, projectId: value.projectId };
        }
        accept(value);
        if (mode === 'start') {
          armed = false;
          details.open = true;
          started?.consumed();
          if (beganNew) {
            adoptingNew = true;
            try { await started?.bound(value.sessionId); } finally { adoptingNew = false; }
          }
        }
      }
    } catch (failure) {
      if (ticket !== revision) return;
      if (mode === 'plan' && !started?.current()) { discardPlan(); return; }
      showError(failure instanceof Error ? failure.message : t('Operation failed'));
    } finally {
      if (ticket === revision) { busy = null; paint(); scheduleRead(); }
    }
  }

  function control(request: InstantControlRequest) {
    return mutate('control', async () => {
      const reply = await api.instantControl(request);
      if (!reply.ok) throw new Error(t(reply.error));
      return reply.data;
    });
  }

  function submit(next: Source) {
    const text = next.idea.trim(), concurrency = countLimit();
    if (!scope || !armed || !text || busy || needsRefresh || concurrency < 1 || (run && !terminal(run))) return;
    if (plan && source?.current()) return;
    if (!next.current()) return;
    if (text.length > 12_000) { showError(t('Shorten the task to 12,000 characters or fewer.')); return; }
    discardPlan();
    run = null;
    source = next;
    plannedWorkers = concurrency;
    const request = { ...scope, idea: text, concurrency };
    void mutate('plan', async () => {
      const reply = await api.instantPlan(request);
      if (!reply.ok) throw new Error(t(reply.error));
      return reply.data;
    });
  }

  start.onclick = () => {
    if (!scope || !plan || run || busy || plannedWorkers !== countLimit() || !source?.current()) return;
    const ms = when.value ? new Date(when.value).getTime() : undefined;
    if (when.validity.badInput || (ms !== undefined && (!Number.isFinite(ms) || ms <= Date.now() || ms > Date.now() + 86_400_000))) {
      showError(t('Choose a start time within the next 24 hours.')); when.focus(); return;
    }
    const request = { planId: plan.planId, concurrency: plannedWorkers, ...(ms === undefined ? {} : { notBefore: ms }) };
    void mutate('start', async () => {
      const reply = await api.instantStart(request);
      if (!reply.ok) throw new Error(t(reply.error));
      return reply.data;
    });
  };
  pause.onclick = () => { if (run && !run.stale) void control({ runId: run.runId, action: run.status === 'paused' ? 'resume' : 'pause' }); };
  cancel.onclick = () => { if (run) void control({ runId: run.runId, action: 'cancel' }); };
  back.onclick = () => { discardPlan(); paint(); idea.focus(); };
  button('New').onclick = () => { run = null; armed = true; discardPlan(); paint(); idea.focus(); };
  retry.onclick = () => void read();
  when.oninput = () => { if (!busy) { showError(); paint(); } };

  function reset() {
    if (!scope) return;
    ++revision; clearTimer();
    scope = null; run = null; armed = false;
    busy = null; needsRefresh = false; adoptingNew = false;
    discardPlan(); paint();
  }
  function select(sessionId: string | null, projectId: string | null) {
    // A catalog repaint can still report New Chat while its own just-created
    // session is being loaded. An explicit New Chat or another selection resets.
    if (adoptingNew && sessionId === null && scope?.projectId === projectId) return;
    if (scope && scope.sessionId === sessionId && scope.projectId === projectId) return;
    reset();
    scope = { sessionId, projectId };
    if (sessionId) void read();
  }
  onLanguageChange(() => { rendered = ''; paint(); });
  window.addEventListener('beforeunload', () => { ++revision; clearTimer(); }, { once: true });
  return {
    select, reset, submit,
    arm() {
      if (!scope || busy === 'start' || (run && (!terminal(run) || primePending(run)))) return;
      if (run && terminal(run)) { run = null; discardPlan(); }
      armed = true;
      paint(); idea.focus();
    },
    disarm() {
      if (!armed || busy === 'start') return;
      if (busy === 'plan') { ++revision; busy = null; }
      armed = false;
      discardPlan(); paint();
    },
    inputChanged() {
      if (!armed) return;
      if (!busy && source && !source.current()) discardPlan();
      if (!busy) paint();
    },
    refresh: paint,
    isArmed: () => armed,
    blocksSubmission: () => !!busy || !!plan || needsRefresh || countLimit() < 1,
    isStarting: () => busy === 'start'
  };
}
