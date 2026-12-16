import type { SessionSummary } from '../shared/session.js';
import { $, el } from './dom.js';
import { t } from './i18n.js';

type Candidate = Pick<SessionSummary, 'id' | 'title' | 'conversationId' | 'origin' | 'projectId' | 'browserRecoveryDismissedAt'>;

export function instantMainChat(chat: Candidate): boolean {
  return !!chat.conversationId && !chat.browserRecoveryDismissedAt &&
    chat.origin?.kind !== 'worker' && chat.origin?.kind !== 'helper';
}

/** Picking a chat navigates locally. It never submits the draft or runs the planner. */
export function initInstantChatPicker() {
  const dialog = $<HTMLDialogElement>('instantChatPicker');
  const target = $<HTMLSelectElement>('instantChatTarget');
  const next = $<HTMLButtonElement>('instantChatPickerContinue');
  let scope: { list: () => readonly Candidate[]; choose: (chat: Candidate) => void; shown: Map<string, Candidate> } | null = null;
  const close = () => {
    scope = null;
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
  };
  $('instantChatPickerCancel').onclick = close;
  dialog.addEventListener('cancel', () => { scope = null; });
  target.onchange = () => { next.disabled = !target.value; };
  next.onclick = () => {
    const current = scope;
    const id = target.value;
    const shown = current?.shown.get(id);
    const chosen = shown && current?.list().find(row => row.id === id && row.conversationId === shown.conversationId &&
      row.projectId === shown.projectId && instantMainChat(row));
    if (!current || !shown) return;
    if (!chosen) { open(current.list, current.choose); return; }
    close();
    current.choose(chosen);
  };
  function open(list: () => readonly Candidate[], choose: (chat: Candidate) => void) {
    const candidates = list().filter(instantMainChat);
    scope = { list, choose, shown: new Map(candidates.map(chat => [chat.id, { ...chat }])) };
    const placeholder = el('option', '', t('Select a chat')) as HTMLOptionElement;
    placeholder.value = '';
    target.replaceChildren(placeholder);
    for (const chat of candidates) {
      const row = el('option', '', chat.title || t('Untitled chat')) as HTMLOptionElement;
      row.value = chat.id;
      target.append(row);
    }
    $('instantChatPickerField').hidden = !candidates.length;
    $('instantChatPickerEmpty').hidden = !!candidates.length;
    next.hidden = !candidates.length;
    next.disabled = true;
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    }
    (candidates.length ? target : $('instantChatPickerCancel')).focus();
  }
  return { open };
}
