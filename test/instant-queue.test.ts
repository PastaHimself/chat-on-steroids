import { describe, expect, it } from 'vitest';
import {
  blockInstantTask, claimInstantTask, controlInstantQueue, createInstantQueue,
  instantQueueSchema, nextInstantWakeAt, reportInstantTask, reviewInstantTask,
  type InstantQueue
} from '../src/shared/instant-queue.js';

const plan = {
  tasks: [
    { id: 'a', task: 'Read the source', verify: 'Cite the function', dependsOn: [] },
    { id: 'b', task: 'Explain the function', verify: 'Check the example', dependsOn: ['a'] },
    { id: 'c', task: 'Read the tests', verify: 'Cite the test', dependsOn: [] },
    { id: 'd', task: 'Compare the two', verify: 'Check both citations', dependsOn: ['b', 'c'] }
  ]
};
const pending = (maxWorkers = 2, notBefore = 0) => createInstantQueue(plan, maxWorkers, 'run', notBefore);
const approved = (maxWorkers = 2, notBefore = 0) => controlInstantQueue(pending(maxWorkers, notBefore), 'approve');
const restore = (queue: InstantQueue) => instantQueueSchema.parse(JSON.parse(JSON.stringify(queue)));
const report = (queue: InstantQueue, id = 'a', worker = 'one') => reportInstantTask(queue, 'run:' + id, worker, 'Evidence');
const pass = (queue: InstantQueue, id = 'a') => reviewInstantTask(queue, 'run:' + id, true, 'Checked');

describe('Instant assignment queue', () => {
  it('keeps approval distinct from resume and never mutates the unapproved snapshot', () => {
    const queue = pending();
    expect(controlInstantQueue(queue, 'resume')).toBe(queue);
    expect(nextInstantWakeAt(queue)).toBeNull();
    expect(claimInstantTask(queue, 123, 'one')).toBeNull();
    const ready = controlInstantQueue(queue, 'approve');
    expect(nextInstantWakeAt(ready)).toBe(0);
    expect(queue.status).toBe('approval');
    const first = claimInstantTask(ready, 0, 'one')!;
    expect(first.task).toMatchObject({ id: 'a', workerId: 'one', dispatchId: 'run:a' });
    expect(ready.tasks[0]!.status).toBe('pending');
  });

  it('retains the actual acceptance time across restore and rejects it on unfinished work', () => {
    const claimed = claimInstantTask(approved(), 0, 'one')!;
    const checked = reviewInstantTask(report(claimed.queue), 'run:a', true, 'Checked', 0, 123);
    expect(restore(checked).tasks[0]).toMatchObject({ status: 'passed', acceptedAt: 123 });
    expect(instantQueueSchema.safeParse({ ...claimed.queue, tasks: claimed.queue.tasks.map((task, i) =>
      i ? task : { ...task, acceptedAt: 123 }) }).success).toBe(false);
  });

  it('respects per-run capacity and plan order among eligible tasks, including fan-in', () => {
    const first = claimInstantTask(approved(), 0, 'one')!;
    expect(claimInstantTask(first.queue, 0, 'one')).toBeNull();
    const second = claimInstantTask(restore(first.queue), 0, 'two')!;
    expect(second.task.id).toBe('c');
    const awaiting = report(second.queue);
    expect(restore(awaiting).tasks[0]!.status).toBe('review');
    expect(nextInstantWakeAt(awaiting)).toBeNull();
    expect(claimInstantTask(awaiting, 0, 'one')).toBeNull();
    const third = claimInstantTask(pass(awaiting), 0, 'one')!;
    expect(third.task.id).toBe('b');
    expect(nextInstantWakeAt(third.queue)).toBeNull();
    const oneParent = pass(report(third.queue, 'b'), 'b');
    expect(claimInstantTask(oneParent, 0, 'one')).toBeNull();
    const both = pass(report(oneParent, 'c', 'two'), 'c');
    const last = claimInstantTask(restore(both), 0, 'two')!;
    expect(last.task.id).toBe('d');
    const done = restore(pass(report(last.queue, 'd', 'two'), 'd'));
    expect(done.status).toBe('completed');
    expect(controlInstantQueue(done, 'cancel')).toBe(done);
    expect(nextInstantWakeAt(done)).toBeNull();
  });

  it('never oversubscribes an independent backlog', () => {
    const independent = { tasks: plan.tasks.map(task => ({ ...task, dependsOn: [] })) };
    const ready = controlInstantQueue(createInstantQueue(independent, 1, 'run'), 'approve');
    const first = claimInstantTask(ready, 0, 'one')!;
    expect(nextInstantWakeAt(first.queue)).toBeNull();
    expect(claimInstantTask(restore(first.queue), 0, 'two')).toBeNull();
    expect(claimInstantTask(report(first.queue), 0, 'two')?.task.id).toBe('b');
  });

  it('fills each configured limit exactly once from a backlog, including after reload', () => {
    const tasks = Array.from({ length: 9 }, (_, i) => ({ id: 't' + i, task: 'Read file ' + i, verify: 'Cite it', dependsOn: [] }));
    for (let limit = 1; limit <= 8; limit++) {
      let queue = controlInstantQueue(createInstantQueue({ tasks }, limit, 'run'), 'approve');
      for (let i = 0; i < limit; i++) {
        const claim = claimInstantTask(restore(queue), 0, 'worker-' + i)!;
        expect(claim.task.dispatchId).toBe('run:t' + i);
        queue = claim.queue;
      }
      expect(claimInstantTask(restore(queue), 0, 'extra')).toBeNull();
    }
  });

  it('keeps the approved result format and counts it against the same plan limit on restore', () => {
    const tasks = Array.from({ length: 8 }, (_, i) => ({ id: 't' + i, task: 'x'.repeat(1170), verify: 'check', dependsOn: [] }));
    const queue = createInstantQueue({ tasks }, 2, 'run');
    const withFormat = queue.tasks.map(task => ({ ...task, resultFormat: 'json-object' as const }));
    expect(instantQueueSchema.safeParse({ ...queue, tasks: withFormat }).success).toBe(false);
    const small = restore({ ...queue, tasks: withFormat.slice(0, 1) });
    expect(small.tasks[0]!.resultFormat).toBe('json-object');
  });

  it('rejects duplicate, wrong-worker, out-of-order and other-run events', () => {
    const running = claimInstantTask(approved(), 0, 'one')!.queue;
    expect(pass(running)).toBe(running);
    expect(report(running, 'a', 'other')).toBe(running);
    expect(reportInstantTask(running, 'old:a', 'one', 'done')).toBe(running);
    const reviewing = report(running);
    expect(reportInstantTask(reviewing, 'run:a', 'one', 'replacement')).toBe(reviewing);
    const checked = pass(reviewing);
    expect(reviewInstantTask(checked, 'run:a', false, 'late')).toBe(checked);
    expect(blockInstantTask(checked, 'run:a', 'late failure')).toBe(checked);
  });

  it('never reclaims or resumes an ambiguous send even across restart', () => {
    const claim = claimInstantTask(approved(1), 0, 'one')!;
    const restored = restore(claim.queue);
    expect(claimInstantTask(restored, 1_000_000, 'two')).toBeNull();
    const blocked = restore(blockInstantTask(restored, claim.task.dispatchId, 'Delivery unknown'));
    expect(blocked.status).toBe('blocked');
    expect(controlInstantQueue(blocked, 'resume')).toBe(blocked);
    expect(controlInstantQueue(blocked, 'approve')).toBe(blocked);
    expect(report(blocked)).toBe(blocked);
    expect(nextInstantWakeAt(blocked)).toBeNull();
  });

  it('keeps a failed check blocked when another worker finishes; never accepts empty or oversized proof', () => {
    const first = claimInstantTask(approved(), 0, 'one')!.queue;
    const running = claimInstantTask(first, 0, 'two')!.queue;
    // Reports up to 8000 chars are stored; notes up to 2000. Empty or beyond-limit values block.
    for (const invalid of ['  ', 'x'.repeat(8001)]) {
      expect(reportInstantTask(running, 'run:a', 'one', invalid).status).toBe('blocked');
    }
    for (const invalid of ['  ', 'x'.repeat(8001)]) {
      expect(reviewInstantTask(report(running), 'run:a', true, invalid).status).toBe('blocked');
    }
    const blocked = reviewInstantTask(report(running), 'run:a', false, 'No citation');
    const final = restore(pass(report(blocked, 'c', 'two'), 'c'));
    expect(final.status).toBe('blocked');
    expect(final.tasks[0]!.note).toBe('No citation');
    expect(claimInstantTask(final, 1, 'one')).toBeNull();
  });

  it('stops new assignments while paused, accepts existing evidence, and cancels terminally', () => {
    const first = claimInstantTask(approved(), 0, 'one')!.queue;
    const paused = restore(controlInstantQueue(first, 'pause'));
    const checked = pass(report(paused));
    expect(checked.status).toBe('paused');
    expect(controlInstantQueue(checked, 'approve')).toBe(checked);
    expect(claimInstantTask(checked, 1, 'two')).toBeNull();
    const resumed = controlInstantQueue(restore(checked), 'resume');
    const active = claimInstantTask(resumed, 1, 'one')!.queue;
    const cancelled = restore(controlInstantQueue(active, 'cancel'));
    expect(cancelled.tasks.map(t => t.status)).toEqual(['passed', 'cancelled', 'cancelled', 'cancelled']);
    expect(report(cancelled, 'b')).toBe(cancelled);
    expect(controlInstantQueue(cancelled, 'resume')).toBe(cancelled);
    expect(nextInstantWakeAt(cancelled)).toBeNull();
    expect(restore(controlInstantQueue(pending(), 'cancel')).status).toBe('cancelled');
  });

  it('treats a due time as a lower bound, never a substitute for dependency verification', () => {
    const ready = approved(1, 200);
    expect(nextInstantWakeAt(ready)).toBe(200);
    expect(claimInstantTask(ready, 199, 'one')).toBeNull();
    expect(claimInstantTask(ready, NaN, 'one')).toBeNull();
    const first = claimInstantTask(ready, 200, 'one')!.queue;
    expect(claimInstantTask(report(first), 999, 'one')?.task.id).toBe('c');
    const scheduled = reviewInstantTask(report(first), 'run:a', true, 'Checked', 400);
    expect(nextInstantWakeAt(restore(scheduled))).toBe(400);
    expect(claimInstantTask(scheduled, 399, 'one')).toBeNull();
    expect(claimInstantTask(scheduled, 400, 'one')?.task.id).toBe('b');
  });

  it('fails closed on corrupt or inconsistent persisted state and malformed limits', () => {
    for (const bad of [0, -1, 1.5, 9, NaN]) expect(() => pending(bad)).toThrow();
    expect(() => pending(2, -1)).toThrow();
    const first = claimInstantTask(approved(), 0, 'one')!.queue;
    const second = claimInstantTask(first, 0, 'two')!.queue;
    const bad = [
      { ...first, runId: 'other' },
      { ...first, status: 'approval' },
      { ...first, status: 'completed' },
      { ...second, maxWorkers: 1 },
      { ...second, tasks: second.tasks.map(task => task.id === 'c' ? { ...task, workerId: 'one' } : task) },
      { ...first, tasks: first.tasks.map(task => task.id === 'a' ? { ...task, status: 'passed' } : task) },
      { ...first, tasks: first.tasks.map(task => task.id === 'a' ? { ...task, status: 'pending' } : task) },
      { ...first, tasks: first.tasks.map(task => task.id === 'a' ? { ...task, dependsOn: ['d'] } : task) },
      { ...first, tasks: first.tasks.map(task => task.id === 'b'
        ? { ...task, status: 'running', dispatchId: 'run:b', workerId: 'two' } : task) }
    ];
    for (const snapshot of bad) expect(instantQueueSchema.safeParse(snapshot).success).toBe(false);
  });
});
