import { onSwarmChange } from './agents.js';
import { getChatModels } from './chat-models.js';
import { onChatsAtOnceChange } from './chats-at-once.js';
import { getConfig } from './config.js';
import { readDurable, writeDurableNow } from './durable.js';
import { draftInstantPlan } from './goal.js';
import { setInstantSendAuthority } from './instant-authority.js';
import { createInstantController, checkInstantTextResult } from './instant-controller.js';
import { cancelInstantWorker, dispatchInstantWorker, instantWorkerModel, instantWorkerOutcome, recoverInstantWorkerRef, InstantWorkerCapacityError } from './instant-worker.js';
import { logWarn } from './logger.js';
import { findSessionByConversation, getSessionOrNullIfMissing } from './session/store.js';
import { conversationAccessRefusal } from './session/conversation-access.js';
import { isSessionRemoving } from './session/removal.js';

const STORE = 'instant-runs';
let delay: ReturnType<typeof setTimeout> | null = null;
let scheduled = false;
let ticking = false;
let dirty = false;
let unsubscribe: (() => void) | null = null;
let stopped = false;
const shutdown = new AbortController();
let reportedFailure = false;

function wake(at: number | null) {
  if (delay) clearTimeout(delay);
  delay = stopped || at === null ? null : setTimeout(requestInstantPump, Math.max(0, at - Date.now()));
  delay?.unref();
}

function maxWorkers() {
  const { readOnly, multiAgent } = getConfig();
  if (stopped || readOnly || !multiAgent.enabled || multiAgent.autoWorktrees) return 0;
  const global = multiAgent.globalMaxWorkers || multiAgent.maxWorkers;
  return Math.min(global, multiAgent.maxWorkers, multiAgent.chatsAtOnce || 8, 8);
}

export const instantController = createInstantController({
  load: () => readDurable(STORE, { strict: true }),
  save: state => writeDurableNow(STORE, state),
  async session(sessionId) {
    const session = await getSessionOrNullIfMissing(sessionId);
    if (!session?.conversationId || session.browserRecoveryDismissedAt || isSessionRemoving(sessionId) ||
      session.origin?.kind === 'worker' || session.origin?.kind === 'helper') return null;
    if (await conversationAccessRefusal(session.conversationId)) return null;
    const exact = await findSessionByConversation(session.conversationId, { requireUnique: true });
    if (exact?.id !== sessionId || exact.projectId !== session.projectId || isSessionRemoving(sessionId)) return null;
    return { conversationId: session.conversationId, projectId: exact.projectId ?? null };
  },
  profileId: () => getConfig().tunnel.profileId ?? 'default',
  draftPlan: (idea, concurrency) => draftInstantPlan(idea, concurrency, undefined, shutdown.signal),
  maxWorkers,
  canPump: () => !stopped,
  workerModel: () => instantWorkerModel(getChatModels()),
  dispatch: (job, isCurrent) => dispatchInstantWorker(job, () => !stopped && isCurrent()),
  outcome: instantWorkerOutcome,
  recover: recoverInstantWorkerRef,
  isCapacityError: error => error instanceof InstantWorkerCapacityError,
  cancel: cancelInstantWorker,
  check: async (job, result) => checkInstantTextResult(job, result),
  wake
});

/** Coalesce broker notifications. No additional polling or browser opening on startup by this module. */
export function requestInstantPump() {
  if (stopped) return;
  dirty = true;
  if (scheduled || ticking) return;
  scheduled = true;
  setImmediate(() => {
    scheduled = false;
    if (stopped) return;
    ticking = true;
    dirty = false;
    void instantController.tick().then(() => { reportedFailure = false; }).catch(() => {
      if (!reportedFailure) {
        logWarn('Instant Mode could not reconcile its state; no unconfirmed dispatch was retried.');
        reportedFailure = true;
      }
    }).finally(() => {
      ticking = false;
      if (dirty) requestInstantPump();
    });
  });
}

export function startInstantRuntime() {
  if (stopped || unsubscribe) return;
  const stopSwarm = onSwarmChange(requestInstantPump);
  const stopCapacity = onChatsAtOnceChange(requestInstantPump);
  unsubscribe = () => { stopSwarm(); stopCapacity(); };
  setInstantSendAuthority(instantController.canAuthorize);
  requestInstantPump();
}

export function stopInstantRuntime() {
  stopped = true;
  shutdown.abort();
  setInstantSendAuthority(null);
  unsubscribe?.();
  unsubscribe = null;
  wake(null);
}
