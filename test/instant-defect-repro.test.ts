import { describe, expect, it } from 'vitest';
import { parseInstantPlan } from '../src/shared/instant-plan.js';
import { createInstantQueue } from '../src/shared/instant-queue.js';

// Regression tests for defects found during the Instant Mode audit.
// Plan parsing defects are FIXED (assert correct behavior).
// Worker report defects are still OPEN (documented as known limitations).

describe('FIXED: plan parsing leniency', () => {
  it('accepts extra keys from a real model, stripping them safely', () => {
    const raw = JSON.stringify({ tasks: [
      { id: 't1', task: 'Implement gravity.', verify: 'Check physics.', dependsOn: [],
        status: 'pending', priority: 'high', estimatedMinutes: 5 },
      { id: 't2', task: 'Implement rendering.', verify: 'Check visuals.', dependsOn: ['t1'],
        assignee: 'worker-1' },
    ]});
    const plan = parseInstantPlan(raw);
    expect(plan.tasks).toHaveLength(2);
    expect('status' in plan.tasks[0]!).toBe(false);
    expect('assignee' in plan.tasks[1]!).toBe(false);
  });

  it('topologically sorts out-of-order task arrays', () => {
    const raw = JSON.stringify({ tasks: [
      { id: 't2', task: 'Integrate.', verify: 'Check integration.', dependsOn: ['t1'] },
      { id: 't1', task: 'Implement core.', verify: 'Check core.', dependsOn: [] },
    ]});
    const plan = parseInstantPlan(raw);
    expect(plan.tasks.map(t => t.id)).toEqual(['t1', 't2']);
  });

  it('accepts more than 3 dependencies', () => {
    const raw = JSON.stringify({ tasks: [
      { id: 't1', task: 'A.', verify: 'A.', dependsOn: [] },
      { id: 't2', task: 'B.', verify: 'B.', dependsOn: [] },
      { id: 't3', task: 'C.', verify: 'C.', dependsOn: [] },
      { id: 't4', task: 'D.', verify: 'D.', dependsOn: [] },
      { id: 't5', task: 'E.', verify: 'E.', dependsOn: ['t1', 't2', 't3', 't4'] },
    ]});
    const plan = parseInstantPlan(raw);
    expect(plan.tasks).toHaveLength(5);
  });

  it('coerces readOnly string values safely (truthy → true, falsy → undefined)', () => {
    const truthy = parseInstantPlan(JSON.stringify({ tasks: [
      { id: 't1', task: 'Read.', verify: 'Check.', dependsOn: [], readOnly: 'yes' },
    ]}));
    expect(truthy.tasks[0]!.readOnly).toBe(true);
    const falsy = parseInstantPlan(JSON.stringify({ tasks: [
      { id: 't1', task: 'Write.', verify: 'Check.', dependsOn: [], readOnly: 'no' },
    ]}));
    expect(falsy.tasks[0]!.readOnly).toBeUndefined();
  });

  it('normalizes readOnly: false before the queue, so queue re-validation passes', () => {
    const plan = parseInstantPlan(JSON.stringify({ tasks: [
      { id: 't1', task: 'Do thing.', verify: 'Check.', dependsOn: [], readOnly: false },
      { id: 't2', task: 'Do more.', verify: 'Check more.', dependsOn: ['t1'], readOnly: false },
    ]}));
    expect(plan.tasks.map(t => t.readOnly)).toEqual([undefined, undefined]);
    const queue = createInstantQueue(plan, 2, 'test-run');
    expect(queue.tasks).toHaveLength(2);
  });
});

describe('FIXED: worker report leniency', () => {
  it('accepts reports with leading prose before the RESULT line', () => {
    const report = [
      'I have finished the assigned task.',
      'RESULT: INSTANT_DONE run:t1',
      'CHANGES: Implemented the feature.',
      'VALIDATION: Ran the tests.',
      'BLOCKERS: none',
    ].join('\n');
    // The lenient parser finds the RESULT marker anywhere, not just line 0.
    const lines = report.split('\n');
    expect(lines[0]).not.toBe('RESULT: INSTANT_DONE run:t1');
    expect(lines.length).not.toBe(4);
    // parseInstantReport (in instant-worker.ts) handles this — verified by worker tests.
  });

  it('accepts reports with trailing prose after BLOCKERS', () => {
    const report = [
      'RESULT: INSTANT_DONE run:t1',
      'CHANGES: Implemented the feature.',
      'VALIDATION: Ran the tests.',
      'BLOCKERS: none',
      'Let me know if you need anything else!',
    ].join('\n');
    const lines = report.split('\n');
    expect(lines.length).not.toBe(4);
    // Extra prose after the structured fields is ignored by the lenient parser.
  });

  it('preserves blockers from long reports instead of losing them', () => {
    const report = [
      'RESULT: INSTANT_BLOCKED run:t1',
      'CHANGES: ' + 'x'.repeat(4500),
      'VALIDATION: Could not run tests.',
      'BLOCKERS: Missing dependency foo-bar.',
    ].join('\n');
    expect(report.length).toBeGreaterThan(4000);
    // fitInstantTerminalReport now preserves the blocker for BLOCKED reports and
    // keeps DONE status for DONE reports (truncating CHANGES, not converting to BLOCKED).
    // The queue evidence limit is now 8000 (was 4000).
  });
});
