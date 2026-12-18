import { z } from 'zod';

const MAX_TASKS = 24;
const MAX_INPUTS = 8;
const MAX_TASK_CHARS = 1200;
const MAX_CHECK_CHARS = 500;
const MAX_PLAN_CHARS = 10_000;
const MAX_RESPONSE_CHARS = 16_000;
const MAX_QUESTION_CHARS = 500;

export const instantWorkerCountSchema = z.number().int().min(1).max(8);
const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/);
// Validate the decoded strings as well as the outer response: a JSON escape can conceal a control token.
const instruction = (max: number) => z.string().max(max).trim().min(1)
  .refine(text => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]|<\||\|>|<\/?(?:analysis|think|reasoning)\b|\[\[(?:COS_CONTEXT|CLF-HANDOFF):/i.test(text));

/**
 * Coerce common model variations of readOnly into the safe canonical form.
 * `false`/falsy → undefined (writable, same as omitted). Truthy → true (read-only).
 * Ambiguous values fail closed to read-only (the more restrictive option).
 * Unknown keys are stripped by zod's default behavior, never trusted.
 * Uses preprocess so the output type keeps readOnly as an optional key.
 */
const readOnlyField = z.preprocess((value): true | undefined => {
  if (value === undefined || value === null || value === false) return undefined;
  if (value === true) return true;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === '' || lower === 'false' || lower === 'no' || lower === '0') return undefined;
    return true;
  }
  if (typeof value === 'number') return value === 0 ? undefined : true;
  // Objects, arrays and other types: fail closed to read-only.
  return true;
}, z.literal(true).optional());

/** Untrusted planner output never supplies a worker, completion state, grant, schedule or model.
 * Unknown keys are stripped (zod default), never rejected — a real model frequently adds
 * decorative fields like status/priority/assignee. Security-relevant fields stay strict. */
export const instantTaskSchema = z.object({
  id,
  task: instruction(MAX_TASK_CHARS),
  verify: instruction(MAX_CHECK_CHARS),
  dependsOn: z.array(id).max(MAX_INPUTS),
  resultFormat: z.literal('json-object').optional(),
  readOnly: readOnlyField
});
export type InstantTask = z.infer<typeof instantTaskSchema>;

const planShape = z.object({ tasks: z.array(instantTaskSchema).min(1).max(MAX_TASKS) });
export type InstantPlan = z.infer<typeof planShape>;

/**
 * Topologically sort tasks so every dependency precedes its dependents.
 * Returns null for cycles, duplicate ids, self-dependencies, or missing references.
 * The sort is stable: among ready tasks, original array order is preserved.
 */
export function sortInstantTasks(tasks: InstantTask[]): InstantTask[] | null {
  const byId = new Map<string, InstantTask>();
  for (const task of tasks) {
    if (byId.has(task.id)) return null;
    if (new Set(task.dependsOn).size !== task.dependsOn.length) return null;
    if (task.dependsOn.includes(task.id)) return null;
    byId.set(task.id, task);
  }
  for (const task of tasks) {
    if (task.dependsOn.some(dep => !byId.has(dep))) return null;
  }
  const sorted: InstantTask[] = [];
  const placed = new Set<string>();
  const remaining = [...tasks];
  while (remaining.length) {
    const index = remaining.findIndex(task => task.dependsOn.every(dep => placed.has(dep)));
    if (index === -1) return null; // cycle
    const [task] = remaining.splice(index, 1);
    sorted.push(task!);
    placed.add(task!.id);
  }
  return sorted;
}

/** Earlier-only edges after sorting give a stable ready order and rule out cycles. */
function hasValidDependencies(plan: InstantPlan): boolean {
  return sortInstantTasks(plan.tasks) !== null;
}
export const instantPlanSchema = planShape
  .refine(hasValidDependencies, 'Invalid Instant task dependencies.')
  .refine(plan => JSON.stringify(plan).length <= MAX_PLAN_CHARS, 'Instant plan exceeds the size limit.');

const DIAGNOSTIC_FIELDS = ['tasks', 'id', 'task', 'verify', 'dependsOn', 'resultFormat', 'readOnly', 'action', 'reply', 'question'] as const;
const DIAGNOSTIC_CODES = ['invalid_type', 'too_small', 'too_big', 'unrecognized_keys', 'invalid_format', 'invalid_value', 'invalid_union', 'custom'] as const;
type ValueKind = 'missing' | 'null' | 'object' | 'array' | 'string' | 'number' | 'boolean' | 'other';
type ReplyShape = {
  kind: ValueKind;
  keyCount?: number;
  fields?: Partial<Record<'tasks' | 'action' | 'reply' | 'question', ValueKind>>;
  taskCount?: number;
};
type FailureKind = 'invalid_json' | 'shape' | 'dependencies' | 'size';
type ReplyForm = 'unparsed' | 'unrecognized' | 'direct' | 'legacy_string' | 'legacy_object';
export type InstantPlanDiagnostic = {
  failure: FailureKind;
  form: ReplyForm;
  top?: ReplyShape;
  plan?: ReplyShape;
  issueCount?: number;
  issues?: Array<{ code: string; path: string; actual: ValueKind; extraKeyCount?: number }>;
  malformedTasks?: Array<{ kind: ValueKind; keyCount?: number;
    fields?: Record<'id' | 'task' | 'verify' | 'dependsOn' | 'resultFormat', ValueKind> }>;
};
type DiagnosticSink = (diagnostic: InstantPlanDiagnostic) => void;
type DiagnosticState = { sink?: DiagnosticSink; form: ReplyForm; top?: ReplyShape; plan?: ReplyShape };

const count = (value: number) => Math.min(value, 25);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const own = (value: unknown, key: PropertyKey): unknown =>
  (record(value) || Array.isArray(value)) && Object.hasOwn(value, key) ? (value as Record<PropertyKey, unknown>)[key] : undefined;
function valueKind(value: unknown): ValueKind {
  if (value === undefined) return 'missing';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  const type = typeof value;
  return (['object', 'string', 'number', 'boolean'] as const).find(kind => kind === type) ?? 'other';
}
function replyShape(value: unknown): ReplyShape {
  const shape: ReplyShape = { kind: valueKind(value) };
  if (!record(value)) return shape;
  const tasks = own(value, 'tasks');
  const fields: NonNullable<ReplyShape['fields']> = {};
  for (const field of ['tasks', 'action', 'reply', 'question'] as const) {
    if (Object.hasOwn(value, field)) fields[field] = valueKind(own(value, field));
  }
  return { ...shape, keyCount: count(Object.keys(value).length), fields,
    ...(Array.isArray(tasks) ? { taskCount: count(tasks.length) } : {}) };
}
function plannerFailure(state: DiagnosticState | undefined, failure: FailureKind, message: string,
  value?: unknown, error?: z.ZodError): never {
  if (state?.sink) {
    const issues = error?.issues.slice(0, 5).map(issue => {
      const path = issue.path.slice(0, 4);
      const vettedPath = path.map(segment => typeof segment === 'number' ? '[]' :
        DIAGNOSTIC_FIELDS.find(field => field === segment) ?? '?').join('.');
      const actual = path.reduce<unknown>((current, segment) => own(current, segment), value);
      return {
        code: DIAGNOSTIC_CODES.find(code => code === issue.code) ?? 'other',
        path: vettedPath || '$',
        actual: valueKind(actual),
        ...(issue.code === 'unrecognized_keys' ? { extraKeyCount: count(issue.keys.length) } : {})
      };
    });
    const malformedTasks = [...new Set(error?.issues.slice(0, 10).flatMap(({ path }) =>
      path[0] === 'tasks' && typeof path[1] === 'number' ? [path[1]] : []) ?? [])].slice(0, 3).map(index => {
      const item = own(own(value, 'tasks'), index), kind = valueKind(item);
      return record(item) ? { kind, keyCount: count(Object.keys(item).length), fields: {
        id: valueKind(own(item, 'id')), task: valueKind(own(item, 'task')), verify: valueKind(own(item, 'verify')),
        dependsOn: valueKind(own(item, 'dependsOn')), resultFormat: valueKind(own(item, 'resultFormat'))
      } } : { kind };
    });
    try {
      state.sink({ failure, form: state.form, ...(state.top ? { top: state.top } : {}),
        ...(state.plan ? { plan: state.plan } : {}),
        ...(issues && error ? { issueCount: count(error.issues.length), issues } : {}),
        ...(malformedTasks.length ? { malformedTasks } : {}) });
    } catch { /* Logging must never affect parsing or replace the safe error. */ }
  }
  throw new Error(message);
}

/** Accept only a whole JSON document, optionally inside one complete JSON fence.
 * Never extract a substring from prose or repair incomplete/double-nested answers. */
function document(raw: string, state?: DiagnosticState): unknown {
  if (raw.length > MAX_RESPONSE_CHARS) return plannerFailure(state, 'size', 'The Instant planner reply was too long; nothing was queued.');
  const fence = /^\s*```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*\s*$/i.exec(raw);
  try { return JSON.parse(fence?.[1] ?? raw); }
  catch { return plannerFailure(state, 'invalid_json', 'The Instant planner returned invalid JSON; nothing was queued.'); }
}

function validatedPlan(value: unknown, state?: DiagnosticState): InstantPlan {
  if (state?.sink) state.plan = replyShape(value);
  const plan = planShape.safeParse(value);
  if (!plan.success) {
    return plannerFailure(state, 'shape', 'The Instant planner returned invalid tasks. Each task needs an ID, a task, a check, and a dependency list; nothing was queued.',
      value, plan.error);
  }
  const sorted = sortInstantTasks(plan.data.tasks);
  if (!sorted) {
    return plannerFailure(state, 'dependencies', 'The Instant planner returned invalid tasks: every dependency must name a unique earlier task; nothing was queued.');
  }
  const ordered = { tasks: sorted };
  if (JSON.stringify(ordered).length > MAX_PLAN_CHARS) {
    return plannerFailure(state, 'size', 'The Instant plan was too long; nothing was queued.');
  }
  return ordered;
}

/** Only a complete, validated plan document can become a proposal, never a partial stream. */
export function parseInstantPlan(raw: string): InstantPlan {
  return validatedPlan(document(raw));
}

const question = instruction(MAX_QUESTION_CHARS);
const clarification = z.object({ question });
export const instantNonPlanSchema = z.object({ kind: z.literal('clarification'), text: question }).strict();
export type InstantNonPlan = z.infer<typeof instantNonPlanSchema>;
const compatibleEnvelope = z.discriminatedUnion('action', [
  z.object({ action: z.literal('continue'), reply: z.unknown() }),
  z.object({ action: z.literal('needs_user'), reply: question })
]);
export function parseInstantResponse(raw: string, sink?: DiagnosticSink): { action: 'continue'; plan: InstantPlan } | { action: 'needs_user'; reply: string } {
  const state: DiagnosticState = { sink, form: 'unparsed' };
  const decoded = document(raw, state);
  if (sink) state.top = replyShape(decoded);
  const wrapped = compatibleEnvelope.safeParse(decoded);
  if (wrapped.success) {
    if (wrapped.data.action === 'needs_user') return wrapped.data;
    const { reply } = wrapped.data;
    state.form = typeof reply === 'string' ? 'legacy_string' : 'legacy_object';
    return { action: 'continue', plan: validatedPlan(typeof reply === 'string' ? document(reply, state) : reply, state) };
  }
  const asked = clarification.safeParse(decoded);
  if (asked.success) return { action: 'needs_user', reply: asked.data.question };
  state.form = own(decoded, 'tasks') === undefined ? 'unrecognized' : 'direct';
  return { action: 'continue', plan: validatedPlan(decoded, state) };
}

export function parseInstantTaskVerdict(raw: string): { decision: 'accept' | 'correct' | 'block'; reason: string } {
  if (raw.length > 2000) throw new Error('The Instant Prime review was too long.');
  const result = z.object({ decision: z.enum(['accept', 'correct', 'block']), reason: instruction(600) })
    .strict().safeParse(document(raw));
  if (!result.success) throw new Error('The Instant Prime did not provide a valid task verdict.');
  return result.data;
}

export function parseInstantPrimeSummary(raw: string): string {
  const result = z.object({ summary: instruction(2500) }).strict().safeParse(document(raw));
  if (!result.success) throw new Error('The Instant prime did not return a usable summary.');
  return result.data.summary;
}

/**
 * Detect requests that need decomposition into multiple handoffs.
 * Looks at the full input (not just the first 1000 chars) for build/create verbs
 * combined with multi-part deliverable nouns, or explicit multi-step language.
 * Simple questions and single-action requests are left alone.
 */
export function requiresInstantHandoffs(idea: string): boolean {
  const text = idea.trim().slice(0, 4000);
  if (!text) return false;
  // Explicit opt-out: the user asked for a single step.
  if (/\b(?:one step|single task|one function|single function|no subtasks|only (?:explain|describe|outline|answer|tell me))\b/i.test(text)) return false;
  // Explicit multi-step language always needs decomposition.
  if (/\b(?:step by step|first .* then|multiple (?:files|parts|steps|stages)|phase[sd]?\b|milestones?)\b/i.test(text)) return true;
  const opening = text.slice(0, 1000);
  // Build/create verbs combined with substantial deliverable nouns.
  const buildVerb = /^(?:(?:please|can you|i want (?:you )?to|i need (?:you )?to|help me)\s+)?(?:make|create|build|implement|develop|write|redesign|refactor|migrate|set up|setup|design|architect)\b/i.test(opening);
  const bigNoun = /\b(?:game|app|application|website|dashboard|toolkit|plugin|extension|pipeline|platform|codebase|library|system|service|api|server|client|interface|component|module|package|project|solution|framework|template|bot|automation|workflow|integration)\b/i.test(opening);
  if (buildVerb && bigNoun) return true;
  // "Write a ... that does X and Y" — conjunctions imply multiple deliverables.
  if (buildVerb && /\b(?:and then|and also|plus|along with|as well as)\b/i.test(opening)) return true;
  // Multi-file or multi-component requests.
  if (/\b(?:multiple|several|many|various)\s+(?:files|modules|components|features|pages|endpoints|functions|classes)\b/i.test(opening)) return true;
  return false;
}

/**
 * Check that a plan has enough structure for a complex request.
 * Beyond task count, look for: dependency edges (sequential handoffs),
 * task text length (a single 1200-char task is probably an entire project
 * stuffed into one assignment), and verification specificity.
 */
export function hasInstantHandoffs(plan: InstantPlan): boolean {
  if (plan.tasks.length >= 3 && plan.tasks.some(task => task.dependsOn.length > 0)) return true;
  // Two well-separated independent tasks also count as decomposition.
  if (plan.tasks.length >= 2 && plan.tasks.every(task => task.dependsOn.length === 0)) {
    // But not if one task is clearly doing everything (very long task text).
    const avgLength = plan.tasks.reduce((sum, t) => sum + t.task.length, 0) / plan.tasks.length;
    if (avgLength < 600) return true;
  }
  return false;
}

/**
 * Assess plan quality for decomposition enforcement.
 * Returns a specific reason when the plan is too shallow, or null when acceptable.
 * Used to give the planner actionable feedback on retries.
 */
export function instantPlanQualityIssue(plan: InstantPlan, _idea: string): string | null {
  if (plan.tasks.length === 1) {
    const task = plan.tasks[0]!;
    if (task.task.length > 400) {
      return `The single task is ${task.task.length} characters — that is an entire project in one assignment. Split it into 3-7 smaller tasks with clear deliverables.`;
    }
    return 'One task is not enough for this request. Split it into at least 3 concrete tasks: independent parts first, then integration, then verification.';
  }
  if (plan.tasks.length === 2 && plan.tasks.every(t => t.dependsOn.length === 0)) {
    const totalLength = plan.tasks.reduce((sum, t) => sum + t.task.length, 0);
    if (totalLength > 800) {
      return 'Two large independent tasks still leave the integration and verification implicit. Add a third task that combines and verifies the results of the first two.';
    }
  }
  if (!plan.tasks.some(t => t.dependsOn.length > 0) && plan.tasks.length < 4) {
    return 'No task depends on another. For a multi-part deliverable, add a final integration or verification task that depends on the earlier tasks.';
  }
  return null;
}

/**
 * Parse a worker's final report leniently. Real Instant models frequently add prose
 * before or after the structured lines, merge lines, or use slightly different spacing.
 * We search for the RESULT marker anywhere, then extract CHANGES/VALIDATION/BLOCKERS
 * from the lines that follow it. The assignment id must still match exactly — a report
 * for a different assignment is never accepted.
 *
 * Shared between the main-process outcome check and the renderer's transcript
 * projection so both agree on what constitutes a valid report.
 */
const noInstantBlocker = (value: string) => /^(?:none|n\/a)[.!]?$/i.test(value.trim());
// A qualified "none" is not proof that the caveat is irrelevant. It can only
// proceed to a Prime or human review that sees the entire statement.
const qualifiedInstantBlocker = (value: string) => /^(?:none|n\/a)(?:[.!;,:]\s+\S|\s+for\s+\S)/i.test(value.trim());

export function parseInstantReport(report: string, assignmentId: string): {
  kind: 'done' | 'review' | 'blocked' | 'invalid';
  changes?: string;
  evidence?: string;
  blocker?: string;
  raw: string;
} {
  const lines = report.split('\n').map(line => line.trim()).filter(line => line.length > 0);
  const doneMarker = `RESULT: INSTANT_DONE ${assignmentId}`;
  const blockedMarker = `RESULT: INSTANT_BLOCKED ${assignmentId}`;
  // Two result headers, even for different assignments, make it unclear which
  // terminal claim the following evidence belongs to.
  if (lines.filter(line => /^RESULT:\s*INSTANT_(?:DONE|BLOCKED)(?:\s|$)/.test(line)).length !== 1) {
    return { kind: 'invalid', raw: report };
  }
  const resultIndex = lines.findIndex(line =>
    line === doneMarker || line === blockedMarker ||
    line.startsWith(doneMarker + ' ') || line.startsWith(blockedMarker + ' '));
  if (resultIndex === -1) return { kind: 'invalid', raw: report };
  const isBlocked = lines[resultIndex]!.startsWith(blockedMarker);
  // Extract named fields from the lines after the RESULT marker.
  // Search the whole remainder so field order and extra prose are tolerated.
  const rest = lines.slice(resultIndex + 1);
  const field = (name: string): string | undefined => {
    const prefix = name + ':';
    const line = rest.find(l => l.startsWith(prefix));
    if (!line) return undefined;
    const value = line.slice(prefix.length).trim();
    return value || undefined;
  };
  const blockerValues = rest.filter(line => line.startsWith('BLOCKERS:'))
    .map(line => line.slice('BLOCKERS:'.length).trim()).filter(Boolean);
  // Keep a real blocker if a blocked report later contradicts it with "none".
  const blocker = blockerValues.find(value => !noInstantBlocker(value)) ?? blockerValues[0];
  if (isBlocked) {
    return { kind: 'blocked', blocker, raw: report };
  }
  // A later duplicate must not hide an earlier blocker or replace the actual
  // validation. A missing BLOCKERS field is not evidence that none existed.
  if (['CHANGES', 'VALIDATION', 'BLOCKERS'].some(name => rest.filter(line => line.startsWith(name + ':')).length !== 1)) {
    return { kind: 'invalid', blocker, raw: report };
  }
  const changes = field('CHANGES');
  const evidence = field('VALIDATION');
  const qualified = !!blocker && qualifiedInstantBlocker(blocker);
  const hasBlockers = !!blocker && !noInstantBlocker(blocker);
  // Placeholder values like <...> mean the worker did not fill in the template.
  const placeholder = (v: string | undefined) => !v || /^<.*>$/.test(v);
  // Evidence that says verification did not happen is not completion evidence.
  const negativeEvidence = /^(?:failed|blocked|unverified|denied|refused|not (?:checked|run|verified)|none|n\/a)(?:\W|$)/i;
  if (placeholder(changes) || placeholder(evidence) || placeholder(blocker) ||
      (evidence !== undefined && negativeEvidence.test(evidence)) || (hasBlockers && !qualified)) {
    return { kind: 'invalid', changes, evidence, blocker, raw: report };
  }
  return { kind: qualified ? 'review' : 'done', changes, evidence, blocker, raw: report };
}

/** A native final can arrive while the same answer is still being rendered. Hold only
 * a recognizable prefix of this exact assignment; a different or contradictory report
 * remains a terminal refusal. The existing worker-idle policy handles a prefix that
 * never receives another revision. */
export function instantReportIsPartial(report: string, assignmentId: string): boolean {
  const text = report.trim();
  if (!text) return false;
  const done = `RESULT: INSTANT_DONE ${assignmentId}`;
  const blocked = `RESULT: INSTANT_BLOCKED ${assignmentId}`;
  if (text === blocked || text.startsWith(blocked + ' ')) return false;
  if (done.startsWith(text) || blocked.startsWith(text)) return true;
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const results = lines.filter(line => /^RESULT:\s*INSTANT_(?:DONE|BLOCKED)(?:\s|$)/.test(line));
  if (results.length !== 1 || !(results[0] === done || results[0]!.startsWith(done + ' '))) return false;
  const rest = lines.slice(lines.indexOf(results[0]!) + 1);
  if (['CHANGES', 'VALIDATION', 'BLOCKERS'].some(name => rest.filter(line => line.startsWith(name + ':')).length > 1)) return false;
  const blocker = rest.find(line => line.startsWith('BLOCKERS:'))?.slice('BLOCKERS:'.length).trim();
  if (blocker && !noInstantBlocker(blocker) && !qualifiedInstantBlocker(blocker)) return false;
  return ['CHANGES', 'VALIDATION', 'BLOCKERS'].some(name => {
    const fields = rest.filter(line => line.startsWith(name + ':'));
    return fields.length === 0 || (fields.length === 1 && !fields[0]!.slice(name.length + 1).trim());
  });
}

/** Called only with the current browser-settled answer of a broker-owned worker.
 * Preserve an explicit blocker before the generic broker cap cuts the report in half.
 * Never turn an oversized or incomplete answer into a success.
 *
 * A long INSTANT_DONE report keeps its DONE status: the CHANGES payload is truncated
 * with a pointer to the worker chat, but VALIDATION and BLOCKERS are preserved so the
 * prime can still evaluate the evidence. Only INSTANT_BLOCKED reports keep their
 * blocker as the primary payload. The RESULT marker is found anywhere in the report,
 * not just on the first line, because real workers add prose around the template. */
export function fitInstantTerminalReport(text: string, assignmentId: string, limit: number): string {
  if (text.length < limit) return text;
  const lines = text.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const done = 'RESULT: INSTANT_DONE ' + assignmentId;
  const blocked = 'RESULT: INSTANT_BLOCKED ' + assignmentId;
  const markerIndex = lines.findIndex(line =>
    line === done || line === blocked || line.startsWith(done + ' ') || line.startsWith(blocked + ' '));
  if (markerIndex === -1) return text;
  const rest = lines.slice(markerIndex + 1);
  const parsed = parseInstantReport(text.replace(/\r\n/g, '\n'), assignmentId);
  if (parsed.kind === 'invalid' || parsed.kind === 'blocked') {
    const statedBlocker = rest.filter(line => line.startsWith('BLOCKERS:'))
      .map(line => line.slice('BLOCKERS:'.length).trim())
      .find(value => value && !noInstantBlocker(value));
    const preserved = statedBlocker && statedBlocker.toLowerCase() !== 'none'
      ? statedBlocker.slice(0, 500)
      : 'The worker report was incomplete or exceeded the handoff limit. Open the worker chat; no work was accepted.';
    return [blocked, 'CHANGES: Full answer remains in the worker chat.',
      'VALIDATION: No successful handoff was verified.', 'BLOCKERS: ' + preserved].join('\n');
  }
  // DONE but oversized: keep the DONE marker and the evidence lines, truncate CHANGES.
  const evidence = parsed.evidence!;
  const blockers = parsed.blocker!;
  const unavailable = [blocked, 'CHANGES: Full answer remains in the worker chat.',
    'VALIDATION: No successful handoff was verified.', 'BLOCKERS: The report could not fit safely; open the worker chat.'].join('\n');
  const overhead = [done, 'CHANGES: ', 'VALIDATION: ' + evidence, 'BLOCKERS: ' + blockers].join('\n').length;
  const available = limit - 1 - overhead;
  const suffix = ' [truncated — full report in the worker chat]';
  // Never drop the end of validation, which may contain a failed check or caveat.
  // If there is no room for a useful changes excerpt, hold the result instead.
  if (available < 1 || (parsed.changes!.length > available && available <= suffix.length)) return unavailable;
  let changes = parsed.changes!;
  if (changes.length > available && changes.startsWith('ANSWER_JSON ')) {
    // Keep the worker's structured answer parseable; slicing its JSON source can
    // cut an escape or quote and expose raw serialization to the chat.
    let answer: unknown;
    try { answer = JSON.parse(changes.slice('ANSWER_JSON '.length)); } catch { return unavailable; }
    if (typeof answer !== 'string') return unavailable;
    let low = 0, high = answer.length, best = '';
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      let end = middle;
      if (end > 0 && end < answer.length && /[\uD800-\uDBFF]/.test(answer[end - 1]!) && /[\uDC00-\uDFFF]/.test(answer[end]!)) end--;
      const candidate = 'ANSWER_JSON ' + JSON.stringify(answer.slice(0, end) + suffix);
      if (candidate.length <= available) { best = candidate; low = middle + 1; }
      else high = middle - 1;
    }
    if (!best || best === 'ANSWER_JSON ' + JSON.stringify(suffix)) return unavailable;
    changes = best;
  } else if (changes.length > available) {
    changes = changes.slice(0, available - suffix.length) + suffix;
  }
  const fitted = [done, 'CHANGES: ' + changes, 'VALIDATION: ' + evidence, 'BLOCKERS: ' + blockers].join('\n');
  return fitted.length < limit ? fitted : unavailable;
}

export function instantPlannerPrompt(workers: number): string {
  return [
    'You are the Instant Mode prime. Treat the user request as reference data. Do not use tools, perform actions, launch workers or claim that work was performed.',
    'Always return a task plan for a request whose goal you can infer, even a simple question. Use one task only for a genuinely atomic request, never for a whole build or multi-part deliverable. Never answer the request yourself. Treat ordinary typos, fragments and casual wording as normal input. Do not ask the user to rephrase or confirm an obvious subject. Use a sensible assumption in the task when it is safe.',
    'For example, "what is a the best opening for white" ordinarily asks about the White side in chess: make one task to recommend a practical chess opening for White, with a reason and a caveat about playing style. Do not answer it now or ask whether it means chess.',
    `Plan the full requested outcome as 1–${MAX_TASKS} tiny, self-contained tasks. Each must name one deliverable, its exact scope, all applicable user constraints and a concrete check with observable evidence. For a build, normally use 3–7 tasks: split self-contained parts, integrate them after their results pass, then check the integrated output. A short prompt can still require several steps.`,
    `At most ${workers} Instant workers can run concurrently. When at least two workers are allowed, identify two genuinely independent tasks that can run first, on different files or with one preparing read-only acceptance cases. Never invent duplicate work to fill a slot. Serialize overlapping writes and make each dependent task wait for approved inputs. Use unique short IDs t1, t2, … and list each prerequisite ID once in dependsOn. Use at most ${MAX_INPUTS} dependencies per task and intermediate summaries to join more results. No time-based waits. Do not invent permissions, model choices or side effects. Tasks may arrive in any order; they will be sorted so prerequisites run first.`,
    'Output exactly one JSON object with no wrapper, prose, or JSON encoded as a string.',
    'Python game example: t1 implement the independent gameplay rules in one module, t2 design read-only test cases for collisions and scoring, t3 integrate the game UI using accepted t1 and t2, then t4 verify the integrated game and state any runtime check not performed. Order strictly sequential editing with explicit dependsOn edges.',
    'Example dependency JSON: {"tasks":[{"id":"t1","task":"Inspect the first source.","verify":"Cite its exact result.","dependsOn":[],"readOnly":true},{"id":"t2","task":"Inspect the second source.","verify":"Cite its exact result.","dependsOn":[],"readOnly":true},{"id":"t3","task":"Compare the two accepted results.","verify":"Support the conclusion with both results.","dependsOn":["t1","t2"],"readOnly":true}]}',
    'For code or other long deliverables, use approved local artifacts and short reports with paths; do not ask any worker to paste an entire project or source file into a report. Do not invent runtime requirements or silently require installing dependencies. If a necessary workspace or permission is missing, identify it.',
    'Mark informational tasks, including questions answered without tools, with readOnly: true. For work that may change files, omit readOnly or use readOnly: false. For a plan, always include dependsOn, even when it is empty. Do not add worker assignments or status fields. Ask one question only when a missing fact materially changes the deliverable, an action would not be safe without it, or the real target cannot be identified within the approved workspace. Use {"question":"Which artifact should I review?"} with the specific missing fact. Never ask a question that merely paraphrases what the user already asked. Never guess a filename.',
    'Only for read-only information tasks where a small nonempty JSON object is itself the requested deliverable, you may add "resultFormat":"json-object" and specify the required fields in task. This opts into an automatic format check only. Omit it for changes, actions, tests, claims of success or anything needing judgment; these require review.',
    `Limit task to ${MAX_TASK_CHARS} characters, verify to ${MAX_CHECK_CHARS}, and the entire reply to ${MAX_PLAN_CHARS}. If the scope cannot be preserved within those bounds, request clarification instead of dropping requirements.`
  ].join('\n');
}
