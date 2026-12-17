import { currentCaller, currentCall } from './call-context.js';
import { allowsAnchoredPlan, fail, failIdentity, guard, ok, type SurfaceRegistrar } from './kernel.js';
import { toolDeclaration } from './tool-declarations.js';
import { findSessionByConversation, updateSessionPlan } from '../session/store.js';
import { attachRequestPlan, updateRequestPlan } from '../session/request-plans.js';
import { inboundPlanAnchor } from './inbound.js';
import { recordedRequestTurn } from '../../shared/chronology.js';
import { providerSessionOwner, requestCorrelation } from '../session/correlation.js';
import { getConfig } from '../config.js';
import { agentPlanUpdateSchema, type AgentPlanUpdate } from '../../shared/agent-plan.js';

// A key alone is not a conversation. Require a native request already recorded
// in this very turn, with a short upper bound even if a stale turn never closed.
// This never promotes a headerless call to a request or attributes its transcript.
const MAX_PLAN_PROOF_AGE_MS = 2 * 60_000;

async function updateAnchoredPlan(key: string, update: AgentPlanUpdate, startedAt: number): Promise<boolean> {
  const anchor = inboundPlanAnchor();
  const owner = providerSessionOwner(key);
  if (!anchor || !owner || owner.requestId !== anchor.requestId || !allowsAnchoredPlan(owner.conversationId)) return false;
  const { sessionId, conversationId, requestId } = owner;
  const session = await findSessionByConversation(conversationId, { requireUnique: true });
  if (session?.id !== sessionId || !session.activeTurnId) return false;
  const turnId = session.activeTurnId;
  return updateSessionPlan(sessionId, conversationId, update, startedAt, {
    stillAllowed: live => {
      const proof = providerSessionOwner(key);
      return proof?.requestId === requestId && proof.sessionId === sessionId && proof.conversationId === conversationId &&
        proof.observedAt <= startedAt && Date.now() - proof.observedAt <= MAX_PLAN_PROOF_AGE_MS &&
        live.origin?.kind !== 'worker' && live.origin?.kind !== 'helper' && live.activeTurnId === turnId &&
        recordedRequestTurn(live.requestTurns, requestId, conversationId)?.turnId === turnId &&
        anchor.recordingActive() && allowsAnchoredPlan(conversationId);
    }
  });
}

/**
 * Adapted from OpenAI Codex's update_plan (Apache-2.0), revision
 * 1a4096e273e80da30947e57fdfa45be92858ca91. CoS adds bounded step details and
 * stores the plan under the proven durable session instead of an outer Codex turn.
 */
export function registerPlanTool(reg: SurfaceRegistrar): void {
  reg.register('update_plan', toolDeclaration('update_plan', () => ({
    title: 'Update plan',
    description: 'Updates your task plan in the user’s app. Use for work with several meaningful steps; skip simple tasks. Send the complete plan with short step headlines, useful details and current statuses. Keep at most one step in_progress. Update after completing a step or changing approach. This only displays a plan; it does not execute steps or advance queued stages.',
    inputSchema: agentPlanUpdateSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  })), update => guard('update_plan', async () => {
    if (!reg.sessionToolsLive) return reg.featureDisabled('Session recording', 'Settings → Chat');
    const caller = currentCaller();
    const startedAt = currentCall()?.startedAt ?? Date.now();
    if (caller.sessionId && caller.conversationId) {
      const accepted = await updateSessionPlan(caller.sessionId, caller.conversationId, update, startedAt);
      return accepted ? ok('Plan updated') : fail('This plan update is stale or its chat was replaced. The current plan was preserved.');
    }
    const allowUnattributed = currentCall()?.allowUnattributed ?? getConfig().multiAgent.allowUnattributedCalls;
    if (allowUnattributed && !caller.requestId && !caller.conversationId && caller.providerSessionKey &&
        await updateAnchoredPlan(caller.providerSessionKey, update, startedAt)) return ok('Plan updated');
    if (!allowUnattributed || !caller.requestId) {
      return failIdentity('Exact chat identity or an allowed request-scoped caller is required to update a plan. No plan was changed.');
    }
    const accepted = await updateRequestPlan(caller.requestId, update, startedAt);
    if (!accepted) return fail('This request plan update is stale. The current plan was preserved.');
    // Browser evidence may have landed just before the request-scoped write. Recheck here;
    // correlation.ts covers the opposite ordering and both paths serialize in request-plans.ts.
    const owner = requestCorrelation(caller.requestId);
    if (owner) {
      const attached = await attachRequestPlan(owner);
      if (attached === 'stale') return fail('This plan update is stale or its chat was replaced. The current plan was preserved.');
    }
    return ok(owner ? 'Plan updated' : 'Plan updated for this request and will attach when its chat identity arrives.');
  }));
}
