import { instantWorkerLimit } from '../shared/types.js';
import { globalOccupiedWorkerSlots, isWorkerConversation, onSwarmChange } from './agents.js';
import { getChatModels } from './chat-models.js';
import { onChatsAtOnceChange } from './chats-at-once.js';
import { getConfig } from './config.js';
import { readDurable, writeDurableNow } from './durable.js';
import { draftInstantPlan, summarizeInstantRun, reviewInstantTaskReport } from './goal.js';
import { setInstantSendAuthority } from './instant-authority.js';
import { openInstantChat } from './instant-opening.js';
import { createInstantController, checkInstantTextResult } from './instant-controller.js';
import { cancelInstantWorker, dispatchInstantWorker, instantWorkerModel, instantWorkerOutcome, recoverInstantWorkerRef, InstantWorkerCapacityError } from './instant-worker.js';
import { logWarn } from './logger.js';
import { conversationWasSuperseded, findSessionByConversation, getSessionOrNullIfMissing } from './session/store.js';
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
const changeListeners = new Set<(sessionId: string) => void>();
export function onInstantChange(listener: (sessionId: string) => void): () => void {
  changeListeners.add(listener);
  return () => { changeListeners.delete(listener); };
}

function wake(at: number | null) {
  if (delay) clearTimeout(delay);
  delay = stopped || at === null ? null : setTimeout(requestInstantPump, Math.max(0, at - Date.now()));
  delay?.unref();
}

function maxWorkers() {
  const { readOnly, multiAgent } = getConfig();
  return stopped || readOnly || multiAgent.autoWorktrees ? 0 : instantWorkerLimit(multiAgent);
}

export const instantController = createInstantController({
  load: () => readDurable(STORE, { strict: true }),
  save: state => writeDurableNow(STORE, state),
  async session(sessionId) {
    const session = await getSessionOrNullIfMissing(sessionId);
    if (!session?.conversationId || session.browserRecoveryDismissedAt || isSessionRemoving(sessionId) ||
      session.origin?.kind === 'worker' || session.origin?.kind === 'helper') return null;
    if (isWorkerConversation(session.conversationId) || await conversationWasSuperseded(session.conversationId) ||
      await conversationAccessRefusal(session.conversationId)) return null;
    const exact = await findSessionByConversation(session.conversationId, { requireUnique: true });
    if (exact?.id !== sessionId || exact.projectId !== session.projectId || isSessionRemoving(sessionId)) return null;
    return { conversationId: session.conversationId, projectId: exact.projectId ?? null };
  },
  profileId: () => getConfig().tunnel.profileId ?? 'default',
  openChat: openInstantChat,
  draftPlan: (idea, concurrency, model) => draftInstantPlan(idea, concurrency, undefined, shutdown.signal, model),
  reviewTask: (input, model, signal, profile) => reviewInstantTaskReport(input, model, AbortSignal.any([signal, shutdown.signal]), profile),
  changed: sessionId => { for (const notify of changeListeners) { try { notify(sessionId); } catch { /* A closed view is not a storage failure. */ } } },
  reviewPrime: (tasks, model, signal, profile) => summarizeInstantRun(tasks, model, AbortSignal.any([signal, shutdown.signal]), profile),
  primeIdle: requestInstantPump,
  maxWorkers,
  canPump: () => !stopped,
  workerModel: requested => instantWorkerModel(getChatModels(), requested),
  modelPending: () => getChatModels().state === 'pending',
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

/** Called for real capacity changes, never for a general queue/telemetry notification. */
export function requestInstantCapacityPump() {
  instantController.capacityReleased();
  requestInstantPump();
}

export function startInstantRuntime() {
  if (stopped || unsubscribe) return;
  let occupied = globalOccupiedWorkerSlots();
  const stopSwarm = onSwarmChange(() => {
    const next = globalOccupiedWorkerSlots();
    const released = next < occupied;
    occupied = next;
    if (released) requestInstantCapacityPump();
    else requestInstantPump(); // reconcile actual finishes without treating repark as a free slot
  });
  const stopCapacity = onChatsAtOnceChange(requestInstantCapacityPump);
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
