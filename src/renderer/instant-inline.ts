import type { AppApi } from '../preload/index.js';
import type { InstantComposerReply, InstantControlRequest, InstantDraftView, InstantView } from '../main/instant-controller.js';
import { parseInstantReport, type InstantNonPlan, type InstantTask } from '../shared/instant-plan.js';
import type { InstantQueueTask } from '../shared/instant-queue.js';
import type { SessionSummary } from '../shared/session.js';
import { $, el } from './dom.js';
import { currentLanguage, onLanguageChange, t, tn } from './i18n.js';

type InstantApi = Pick<AppApi, 'instantPlan' | 'instantStart' | 'instantStatus' | 'instantControl' | 'instantHistory' | 'onInstantChange'>;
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
const primePending = (run: InstantView) => run.status === 'completed' && (run.primeReviewState === 'queued' || run.primeReviewState === 'submitted');

export function instantMainChat(chat: Pick<SessionSummary, 'conversationId' | 'origin' | 'browserRecoveryDismissedAt'>): boolean {
  return !!chat.conversationId && !chat.browserRecoveryDismissedAt &&
    chat.origin?.kind !== 'worker' && chat.origin?.kind !== 'helper';
}

function team(workers: number): string {
  return tn('Instant prime + {0} worker', 'Instant prime + {0} workers', workers);
}

const manual = (task: InstantQueueTask, current?: InstantView | null) =>
  task.status === 'review' && (!current?.primeReviewed || task.reviewState === 'manual');

function workText(task: InstantQueueTask): string {
  const report = task.report || '';
  if (!task.dispatchId) return report;
  const parsed = parseInstantReport(report, task.dispatchId);
  if ((parsed.kind === 'done' || parsed.kind === 'review') && parsed.changes) {
    let answer = parsed.changes;
    if (answer.startsWith('ANSWER_JSON ')) {
      try {
        const value: unknown = JSON.parse(answer.slice('ANSWER_JSON '.length));
        if (typeof value === 'string' && value.trim()) answer = value.trim();
      } catch { /* Leave a malformed answer as literal text. */ }
    }
    return answer + (parsed.evidence ? '\n\n' + t('Checked: {0}', [parsed.evidence]) : '') +
      (parsed.kind === 'review' && parsed.blocker ? '\n\n' + t('Reported caveat: {0}', [parsed.blocker]) : '');
  }
  return report;
}

/** Safe display of the small formatting subset used in Instant answers. */
function formatInstantAnswer(box: HTMLElement, text: string) {
  const lines = text.split(/\r?\n/);
  const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map(v => v.trim());
  let list: HTMLElement | null = null;
  let plain: string[] = [];
  const flush = () => {
    if (plain.length) box.append(el('p', 'instant-answer-paragraph', plain.join('\n')));
    plain = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) { flush(); list = null; continue; }
    const heading = /^#{1,4}\s+(.+)$/.exec(line);
    if (heading) { flush(); list = null; box.append(el('h4', 'instant-answer-heading', heading[1]!)); continue; }
    const divider = lines[i + 1] ?? '';
    if (line.trim().startsWith('|') && /^\s*\|(?:\s*:?-{3,}:?\s*\|){2,8}\s*$/.test(divider)) {
      const headers = cells(line);
      if (headers.length === cells(divider).length) {
        flush(); list = null; i++;
        const table = el('table', 'instant-answer-table'), thead = el('thead'), head = el('tr'), body = el('tbody');
        for (const header of headers) { const cell = el('th', '', header); cell.setAttribute('scope', 'col'); head.append(cell); }
        thead.append(head);
        while ((lines[i + 1] ?? '').trim().startsWith('|') && cells(lines[i + 1]!).length === headers.length) {
          const row = el('tr');
          for (const value of cells(lines[++i]!)) row.append(el('td', '', value));
          body.append(row);
        }
        table.append(thead, body); box.append(table); continue;
      }
    }
    const bullet = /^\s*(?:[-*•]|(\d+)\.)\s+(.+)$/.exec(line);
    if (bullet) {
      flush();
      const tag = bullet[1] ? 'ol' : 'ul';
      if (list?.localName !== tag) { list = el(tag, 'instant-answer-list'); box.append(list); }
      list.append(el('li', '', bullet[2]!)); continue;
    }
    list = null; plain.push(line);
  }
  flush();
}

function progress(run: InstantView): string {
  if (run.stale) return terminal(run) ? t('cancelled') : t('Paused');
  const count = run.tasks.filter(task => task.status === 'passed').length;
  const state = run.status === 'running'
    ? run.notBefore > Date.now() ? t('Scheduled {0}', [new Date(run.notBefore).toLocaleString(currentLanguage())])
      : run.tasks.some(task => task.status === 'review') ? (run.tasks.some(task => manual(task, run)) ? t('Waiting for you') : t('Prime is checking')) : t('In progress')
    : { paused: t('Paused'), completed: t('Completed'), blocked: t('Blocked'),
      cancelled: t('cancelled'), approval: t('Needs approval') }[run.status];
  return [state, t('{0} / {1} completed', [count, run.tasks.length]), team(run.maxWorkers)].join(' · ');
}

/** Insert app-owned messages among visible provider rows, without turning
 * them into provider messages or feeding local milestones back to the model. */
export function mergeInstantMessages(rows: HTMLElement[], records: { at: number; row: HTMLElement }[],
  timeOf: (row: HTMLElement) => number | undefined): HTMLElement[] {
  if (!records.length) return rows;
  const merged: HTMLElement[] = [];
  let i = 0;
  for (const row of rows) {
    const at = timeOf(row);
    while (at !== undefined && i < records.length && records[i]!.at < at) merged.push(records[i++]!.row);
    merged.push(row);
  }
  while (i < records.length) merged.push(records[i++]!.row);
  return merged;
}

/**
 * Instant lives in the current chat's transcript. Planning and approval
 * use the same draft owner, never a renderer-picked chat or a second textarea.
 */
export function initInstantInline(api: InstantApi, limit: () => number | string, onState: () => void, onTranscriptChange: () => void = () => {}) {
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
  let plan: InstantDraftView | null = null, run: InstantView | null = null, quickReply: InstantNonPlan | null = null;
  let busy: Operation | null = null, adoptingNew = false;
  let armed = false, needsRefresh = false, plannedWorkers = 0;
  let revision = 0, rendered = '', reading = false, dirty = false;
  let history: InstantView[] = [];
  const archived = new Map<string, { signature: string; row: HTMLElement }>();
  const countLimit = () => {
    const capacity = limit();
    return typeof capacity === 'number' ? Math.min(8, capacity) : 0;
  };
  const showError = (reason = '') => { error.hidden = !reason; error.textContent = reason; };
  const write = (node: HTMLElement, value: string) => { if (node.textContent !== value) node.textContent = value; };

  function taskRow(task: InstantTask | InstantQueueTask, index: number, reviewedRun?: string) {
    const row = el('li');
    const heading = el('div', 'instant-heading');
    heading.append(el('strong', '', String(index + 1) + '. ' + task.task));
    if ('status' in task) {
      row.dataset.state = task.status;
      heading.append(el('span', '', {
        pending: t('Pending'), running: t('In progress'), review: manual(task, run) ? t('Waiting for you') : t('Prime is checking'),
        blocked: t('Blocked'), passed: t('Completed'), cancelled: t('cancelled')
      }[task.status]));
      // Only a broker slot is user-facing; never surface the queue's provisional claim identity.
      if (task.workerId && /^worker-[0-9]+$/.test(task.workerId)) heading.append(el('small', '', task.workerId));
    }
    heading.dir = 'auto';
    row.append(heading);
    const checks = el('details', 'instant-check');
    checks.append(el('summary', '', t('How Prime checks this task')));
    const all = run?.tasks ?? plan?.tasks ?? [];
    if (task.dependsOn.length) checks.append(el('small', '', t('After step: {0}', [task.dependsOn.map(id =>
      String(all.findIndex(candidate => candidate.id === id) + 1)).join(', ')])));
    checks.append(el('small', 'instant-task-text', t('Check: {0}', [task.verify])));
    row.append(checks);

    if ('status' in task) {
      if (task.feedback && task.status !== 'passed') row.append(el('small', 'instant-task-text', t('Prime feedback: {0}', [task.feedback])));
      if (task.report && (!run?.primeReviewed || manual(task, run))) {
        const report = el('div', 'instant-task-text instant-report', workText(task));
        report.dir = 'auto'; row.append(report);
      }
      if (task.reviewReason && manual(task, run)) row.append(el('small', 'instant-task-text', task.reviewReason));
      if (task.note) row.append(el('small', 'instant-task-text', task.note));
      if (task.status === 'review' && task.dispatchId && reviewedRun && manual(task, run)) {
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
    const finished = run && terminal(run) && !primePending(run) && !run.stale;
    panel.hidden = (!!finished || (!armed && !run)) && !needsRefresh;
    paintNext();
    write($('instantStatus'), state);
    const message = run?.message ?? quickReply?.text ?? '';
    $('instantMessage').hidden = !message;
    write($('instantMessage'), message);
    const prime = !run || run.stale ? '' : run.primeSummary ??
      (primePending(run) ? t('Waiting for the Instant prime to summarize.') :
        run.primeReviewState === 'unavailable' ? t('The Instant prime summary is unavailable.') : '');
    $('instantPrime').hidden = !prime;
    write($('instantPrimeText'), prime);
    $('instantDraft').hidden = !armed || !!plan || !!quickReply || !!busy || !!run || needsRefresh;
    $('instantSchedule').hidden = !plan || !!run;
    $('instantSetupNote').hidden = !plan || !!run || scope?.sessionId !== null;
    $('instantReviewNote').hidden = !review;
    write($('instantReviewNote'), run?.primeReviewed && !run.tasks.some(task => manual(task, run)) ? t('Prime checks each worker report before the next task starts.') : t('Check the report before accepting. Rejecting a result blocks this run.'));
    when.disabled = !!busy;
    back.hidden = start.hidden = !plan || !!run;
    back.disabled = !!busy;
    start.disabled = controlsBlocked || !available || plannedWorkers !== available || !source?.current();
    start.textContent = when.value ? t('Start on schedule') : t('Start');
    retry.hidden = !needsRefresh;
    retry.disabled = !!busy;
    button('New').hidden = !run || !terminal(run) || primePending(run) || needsRefresh;
    cancel.hidden = !active;
    pause.hidden = !run || run.stale === true || (run.status !== 'running' && run.status !== 'paused');
    pause.textContent = run?.status === 'paused' ? t('Resume') : t('Pause');
    pause.disabled = cancel.disabled = controlsBlocked;
    const tasks = run?.tasks ?? plan?.tasks ?? [];
    const actionNeeded = run?.tasks.some(task => manual(task, run));
    details.hidden = !tasks.length || (!!run && !actionNeeded && !run.tasks.some(task => task.feedback || task.status === 'blocked') && !run.stale);
    const key = JSON.stringify([run?.runId, review, tasks]);
    if (key !== rendered) {
      rendered = key;
      list.hidden = !tasks.length;
      list.replaceChildren(...tasks.map((task, index) => taskRow(task, index, review ? run?.runId : undefined)));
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
    source = null; plan = null; quickReply = null; plannedWorkers = 0;
    when.value = '';
    $<HTMLDetailsElement>('instantSchedule').open = false;
    if (!run) details.open = false;
    showError();
  }

  // Every read is selected-chat owned. A burst of invalidations during an
  // in-flight snapshot costs one trailing read, not one read per worker.
  function flush() {
    if (!dirty || busy || reading || !scope?.sessionId) return;
    dirty = false; void read(true);
  }

  function remember(view: InstantView) {
    if (view.stale) { history = history.filter(item => item.runId !== view.runId); onTranscriptChange(); return; }
    history = [...history.filter(item => item.runId !== view.runId), view];
    onTranscriptChange();
  }

  // Local transcript projections: never send extra user turns to the external
  // provider to display app-owned reports. Keep one stable node per run/phase.
  function records(owner: string | null) {
    if (!owner || owner !== scope?.sessionId) return [];
    const result: { at: number; row: HTMLElement }[] = [], keep = new Set<string>();
    const message = (id: string, title: string, text: string, at: number, answer = false) => {
      const signature = JSON.stringify([title, text, at, answer]);
      const old = archived.get(id);
      let row = old?.row;
      if (!row || signature !== old?.signature) {
        row = el('article', 'ev ev-assistant_message instant-local-message');
        row.dataset.timelineKey = 'instant:' + id;
        const body = el('div', 'ev-body'), said = el('div', 'said');
        const byline = el('div', 'instant-author', title), content = el('div', 'msg', answer ? '' : text);
        if (answer) formatInstantAnswer(content, text);
        content.dir = 'auto'; said.append(byline, content); body.append(said); row.append(body);
        archived.set(id, { signature, row });
      }
      keep.add(id); result.push({ at, row });
    };
    for (const item of history) {
      if (item.stale || item.sessionId !== owner || item.projectId !== scope?.projectId) continue;
      const at = item.createdAt ?? (item.notBefore || Infinity);
      message(item.runId + ':plan', t('Instant Prime · Plan'), item.tasks.map((task, i) => (i + 1) + '. ' + task.task).join('\n'), at);
      const ended = item.updatedAt ?? at;
      const blocked = item.tasks.filter(task => task.status === 'blocked');
      if (blocked.length) {
        const text = blocked.map(task => task.task + ': ' + (task.note || t('Blocked'))).join('\n');
        message(item.runId + ':blocked', t('Instant Prime · Blocked'), text, ended);
      }
      // Accepted results belong to the originating chat throughout the run and after synthesis.
      // New queues retain the actual acceptance time; older saved queues use their last update.
      const accepted = item.tasks.filter(task => task.status === 'passed' && task.report);
      accepted.forEach(task => message(item.runId + ':answer:' + task.id, t('Accepted worker answer'),
        workText(task), task.acceptedAt ?? ended, true));
      if (item.primeSummary) {
        message(item.runId + ':result', t('Instant Prime · Answer'), item.primeSummary, ended, true);
      } else if ((item.status === 'cancelled' || item.status === 'completed' || blocked.length) &&
          (item.status === 'cancelled' || (!primePending(item) && !accepted.length && !blocked.length))) {
        message(item.runId + ':result', t('Instant Prime · Status'), item.status === 'cancelled'
          ? t('Cancelled') : t('The Instant prime summary is unavailable.'), ended);
      }
    }
    for (const key of archived.keys()) if (!keep.has(key)) archived.delete(key);
    return result.sort((a, b) => a.at - b.at);
  }

  function accept(view: InstantView) {
    if (!scope || scope.sessionId !== view.sessionId || (!view.stale && scope.projectId !== view.projectId)) throw new Error(t('Operation failed'));
    const differentRun = run?.runId !== view.runId;
    run = view.stale ? { ...view, tasks: [] } : view;
    remember(run);
    discardPlan();
    if (differentRun && run.tasks.length) details.open = true;
  }

  async function read(background = false) {
    if (!scope?.sessionId || busy || reading) return;
    const owner = scope.sessionId;
    reading = true;
    const ticket = ++revision;
    if (!background) { busy = 'read'; showError(); paint(); }
    try {
      const [reply, ledger] = await Promise.all([api.instantStatus(owner), api.instantHistory(owner)]);
      if (ticket !== revision) return;
      if (!reply.ok) throw new Error(t(reply.error));
      if (!ledger.ok) throw new Error(t(ledger.error));
      history = ledger.data.filter(item => !item.stale && item.sessionId === owner && item.projectId === scope?.projectId);
      // A late push for an old completed run must not erase a fresh local draft.
      if (reply.data && !(armed && (plan || quickReply || source) && terminal(reply.data))) accept(reply.data);
      else if (!reply.data) run = null;
      onTranscriptChange();
      needsRefresh = false;
    } catch (failure) {
      if (ticket !== revision) return;
      needsRefresh = true;
      showError(failure instanceof Error ? failure.message : t('Operation failed'));
    } finally {
      if (ticket === revision) { reading = false; busy = null; paint(); flush(); }
    }
  }

  async function mutate(mode: Exclude<Operation, 'read'>, operation: () => Promise<InstantComposerReply | InstantView>) {
    if (busy || needsRefresh || !scope) return;
    if (reading) { reading = false; dirty = true; }
    const ticket = ++revision;
    const started = source;
    const beganNew = scope.sessionId === null;
    busy = mode; showError(); paint();
    try {
      const value = await operation();
      if (ticket !== revision) return;
      if ('kind' in value) {
        if (mode !== 'plan' || !source?.current()) { discardPlan(); return; }
        quickReply = value;
      } else if ('planId' in value) {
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
      if (ticket === revision) { busy = null; paint(); flush(); }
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
    ++revision; reading = false; dirty = false; history = [];
    // The host intentionally retains inert provider rows while navigating; no
    // app-owned Prime answer should remain visible under the next chat's title.
    for (const { row } of archived.values()) row.remove();
    archived.clear();
    scope = null; run = null; armed = false;
    busy = null; needsRefresh = false; adoptingNew = false;
    onTranscriptChange();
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
  const unsubscribe = api.onInstantChange((sessionId: string) => {
    // New Chat has no session ID until its own Start returns. A fast worker
    // can finish during that hand-off. Re-read only the ID in our receipt.
    if (busy === 'start' && scope?.sessionId === null) { dirty = true; return; }
    if (!sessionId || sessionId !== scope?.sessionId) return;
    dirty = true; flush();
  });
  onLanguageChange(() => { rendered = ''; paint(); onTranscriptChange(); });
  window.addEventListener('beforeunload', () => { ++revision; unsubscribe(); }, { once: true });
  return {
    select, reset, submit, records,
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
