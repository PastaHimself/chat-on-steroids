import type { InstantPlan } from '../shared/instant-plan.js';
import { cancelInput, listInputs, ownInstantOpening, type InputArgs, type InputEntry } from './session/input.js';
import { sendDesktopInput } from './session/start-input.js';

type Opening = { planId: string; projectId: string | null; profileId: string; model: string; idea: string; createdAt: number; tasks?: InstantPlan['tasks'] };
type OpeningDeps = {
  send(input: InputArgs): Promise<InputEntry>;
  inputs(): Promise<InputEntry[]>;
  cancel(id: string): Promise<boolean>;
  own(id: string, current: () => boolean): () => void;
  wait(): Promise<void>;
  now(): number;
};
const deps: OpeningDeps = {
  send: input => sendDesktopInput(input, { instantOpening: true }),
  inputs: listInputs, cancel: cancelInput, own: ownInstantOpening,
  wait: () => new Promise(resolve => setTimeout(resolve, 250)), now: Date.now
};

/** Reuse the normal New Chat outbox. The approved plan's UUID is the only
 * opening ID, even after a timeout; there is no second send or fallback chat. */
export async function openInstantChat(request: Opening, current: () => boolean, io = deps) {
  const end = io.now() + 75_000;
  const allowed = () => io.now() <= end && current();
  const release = io.own(request.planId, allowed);
  const scope = (row: InputEntry) => row.id === request.planId && row.sessionId === request.planId &&
    row.projectId === request.projectId && row.opening === true && row.instantOpening === true &&
    row.model === request.model && row.reasoningEffort === 'none';
  try {
    if (!allowed()) throw new Error('The approved Instant plan changed.');
    const title = request.tasks?.length === 1 ? 'One task is planned.' : 'The approved plan is queued here.';
    let row = await io.send({
      id: request.planId, sessionId: null, projectId: request.projectId, automation: 'off',
      mode: 'auto', dueAt: request.createdAt, model: request.model, reasoningEffort: 'none',
      text: `My Instant request: ${request.idea}\n\n${title} Reply only: “I’ll post the result here.” Do not perform the request or call tools.`
    });
    while (allowed() && scope(row)) {
      if (row.state === 'sent' && row.sendAuthorizedAt !== undefined && row.deliveredAt !== undefined &&
          row.deliveredSessionId === request.planId && row.conversationId && row.messageId) {
        return { sessionId: request.planId, conversationId: row.conversationId };
      }
      if (row.state === 'failed' || row.state === 'cancelled' || row.error) break;
      await io.wait();
      const next = (await io.inputs()).find(entry => entry.id === request.planId);
      if (!next) break;
      row = next;
    }
  } finally {
    release();
    const unfinished = (await io.inputs().catch(() => [])).find(row => scope(row) &&
      (row.state === 'queued' || row.state === 'browser') && row.sendAuthorizedAt === undefined);
    // The local authority is revoked before a cancellation can yield to Send.
    if (unfinished) await io.cancel(unfinished.id).catch(() => undefined);
  }
  throw new Error('Instant Mode could not confirm the first message in this new chat. No workers were started.');
}
