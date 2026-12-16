import type { SessionSummary } from '../shared/session.js';
export type InstantChatTarget = Pick<SessionSummary, 'id' | 'title' | 'conversationId' | 'origin' | 'projectId' | 'browserRecoveryDismissedAt'>;

export function instantMainChat(chat: InstantChatTarget): boolean {
  return !!chat.conversationId && !chat.browserRecoveryDismissedAt &&
    chat.origin?.kind !== 'worker' && chat.origin?.kind !== 'helper';
}
