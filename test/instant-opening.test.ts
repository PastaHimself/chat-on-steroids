import { describe, expect, it, vi } from 'vitest';
import type { InputEntry } from '../src/main/session/input.js';

vi.mock('../src/main/session/input.js', () => ({ cancelInput: vi.fn(), listInputs: vi.fn(), ownInstantOpening: vi.fn() }));
vi.mock('../src/main/session/start-input.js', () => ({ sendDesktopInput: vi.fn() }));
import { openInstantChat } from '../src/main/instant-opening.js';

const opening = { planId: '245f890c-447a-4b6f-907e-c84968b5adfb', projectId: null,
  profileId: 'current-profile', model: 'gpt-6', idea: 'Prepare a project plan.', createdAt: 1 };
const entry: InputEntry = {
  id: opening.planId, sessionId: opening.planId, projectId: null, text: opening.idea, mode: 'auto',
  dueAt: 1, model: opening.model, reasoningEffort: 'none', automation: 'off', state: 'queued',
  owner: null, createdAt: 1, conversationId: null, opening: true, exactModel: true, instantOpening: true
};
const accepted: InputEntry = { ...entry, state: 'sent', owner: 'browser', conversationId: 'native-chat',
  sendAuthorizedAt: 3, deliveredAt: 4, deliveredSessionId: opening.planId, messageId: 'native-message' };
function fixture(initial = entry) {
  let time = 2, active = true;
  const release = vi.fn(() => { active = false; });
  return { release, active: () => active, io: {
    send: vi.fn(async (_input: import('../src/main/session/input.js').InputArgs) => initial), inputs: vi.fn(async () => [entry]),
    own: vi.fn((_id: string, _allowed: () => boolean) => release),
    cancel: vi.fn(async (_id: string) => true), now: () => time, wait: vi.fn(async () => { time += 250; })
  } };
}

describe('approved Instant mode native opening', () => {
  it('uses the same approved queue id and exact Instant with no Goal mode; returns the native receipt', async () => {
    const { io, release } = fixture();
    io.inputs.mockResolvedValue([accepted]);
    await expect(openInstantChat(opening, () => true, io)).resolves.toEqual({
      sessionId: opening.planId, conversationId: 'native-chat'
    });
    expect(io.send).toHaveBeenCalledOnce();
    expect(io.send.mock.calls[0]).toMatchObject([{ id: opening.planId, sessionId: null, automation: 'off', reasoningEffort: 'none', model: opening.model }]);
    expect(io.cancel).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it.each([{ deliveredSessionId: 'other-chat' }, { messageId: undefined }, { sendAuthorizedAt: undefined }, { projectId: 'other-project' }])(
    'does not guess at mismatching or incomplete receipts (%o)', async changes => {
      const row = { ...accepted, ...changes };
      const { io } = fixture(row);
      io.inputs.mockResolvedValueOnce([]);
      await expect(openInstantChat(opening, () => true, io)).rejects.toThrow('No workers');
      expect(io.send).toHaveBeenCalledOnce();
    });

  it('revokes pre-Send permission before attempting cancellation on profile drift', async () => {
    let current = true;
    const { io, active } = fixture();
    io.wait.mockImplementationOnce(async () => { current = false; });
    io.cancel.mockImplementationOnce(async () => { expect(active()).toBe(false); return true; });
    await expect(openInstantChat(opening, () => current, io)).rejects.toThrow('No workers');
    expect(io.cancel).toHaveBeenCalledWith(opening.planId);
  });

  it('does not withdraw or replay an opening already past the Send permit', async () => {
    const row: InputEntry = { ...entry, state: 'browser', sendAuthorizedAt: 3, error: 'receipt pending' };
    const { io } = fixture(row);
    io.inputs.mockResolvedValue([row]);
    await expect(openInstantChat(opening, () => true, io)).rejects.toThrow('No workers');
    expect(io.cancel).not.toHaveBeenCalled();
    expect(io.send).toHaveBeenCalledOnce();
  });
});
