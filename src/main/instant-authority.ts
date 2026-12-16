/** Pre-click authority belongs to the controller ledger, never to a browser tab or a prompt.
 * There is no permission during startup, shutdown, an uncertain write, or a stale registration. */
type InstantSendAuthority = (assignmentId: string, runId: string, workerId: string, phase: 'redeem' | 'send') => Promise<boolean>;
let authority: InstantSendAuthority | null = null;

export function setInstantSendAuthority(fn: InstantSendAuthority | null): void {
  authority = fn;
}

export async function authorizeInstantSend(assignmentId: string, runId: string, workerId: string, phase: 'redeem' | 'send'): Promise<boolean> {
  const grant = authority;
  if (!grant) return false;
  try {
    return await grant(assignmentId, runId, workerId, phase) === true && authority === grant;
  } catch { return false; }
}
