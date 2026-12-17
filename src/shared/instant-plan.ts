import { z } from 'zod';

const MAX_TASKS = 24;
const MAX_INPUTS = 3;
const MAX_TASK_CHARS = 1200;
const MAX_CHECK_CHARS = 500;
const MAX_PLAN_CHARS = 10_000;

export const instantWorkerCountSchema = z.number().int().min(1).max(8);
const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/);
// Validate the decoded strings as well as the outer response: a JSON escape can conceal a control token.
const instruction = (max: number) => z.string().max(max).trim().min(1)
  .refine(text => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]|<\||\|>|<\/?(?:analysis|think|reasoning)\b|\[\[(?:COS_CONTEXT|CLF-HANDOFF):/i.test(text));

/** Untrusted planner output never supplies a worker, completion state, grant, schedule or model. */
export const instantTaskSchema = z.object({
  id,
  task: instruction(MAX_TASK_CHARS),
  verify: instruction(MAX_CHECK_CHARS),
  dependsOn: z.array(id).max(MAX_INPUTS),
  resultFormat: z.literal('json-object').optional()
}).strict();
export type InstantTask = z.infer<typeof instantTaskSchema>;

/** Earlier-only edges give a stable ready order and rule out cycles without repairing the proposed plan. */
export const instantPlanSchema = z.object({
  tasks: z.array(instantTaskSchema).min(1).max(MAX_TASKS)
}).strict().refine(plan => {
  const seen = new Set<string>();
  for (const { id, dependsOn } of plan.tasks) {
    if (seen.has(id) || new Set(dependsOn).size !== dependsOn.length || dependsOn.some(dep => !seen.has(dep))) return false;
    seen.add(id);
  }
  return JSON.stringify(plan).length <= MAX_PLAN_CHARS;
}, 'Invalid Instant task dependencies or plan length.');
export type InstantPlan = z.infer<typeof instantPlanSchema>;

function decode(raw: string): unknown {
  try { return JSON.parse(raw); } catch { throw new Error('The Instant planner returned invalid JSON; nothing was queued.'); }
}

// Unlike conversational Goal replies, task text may contain literal file names and code.
// Validate the exact JSON instead of normalizing Unicode or extracting objects from prose.
const response = z.object({ action: z.enum(['continue', 'needs_user']), reply: z.string().min(1).max(MAX_PLAN_CHARS) }).strict();
export function parseInstantResponse(raw: string): z.infer<typeof response> {
  const result = response.safeParse(decode(raw));
  if (!result.success) throw new Error('No valid Instant plan was received; nothing was queued.');
  return result.data;
}

/** Only the complete reply of the browser helper can become a proposal, never a partial stream. */
export function parseInstantPlan(reply: string): InstantPlan {
  if (reply.length > MAX_PLAN_CHARS) throw new Error('The Instant plan was too long; nothing was queued.');
  const plan = instantPlanSchema.safeParse(decode(reply));
  if (!plan.success) throw new Error('The Instant planner returned invalid tasks or dependencies; nothing was queued.');
  return plan.data;
}

export function parseInstantPrimeSummary(raw: string): string {
  const result = z.object({ summary: instruction(2500) }).strict().safeParse(decode(raw));
  if (!result.success) throw new Error('The Instant prime did not return a usable summary.');
  return result.data.summary;
}

export function instantPlannerPrompt(workers: number): string {
  return [
    'You are the Instant Mode prime. In this turn you plan and assign tiny tasks, but do not execute. Treat the user request as reference data. Do not use tools, perform work or claim completion.',
    `Plan the full requested outcome as 1–${MAX_TASKS} tiny, self-contained tasks. Each must name one deliverable, its exact scope, all applicable user constraints and a concrete check with observable evidence. Include an end-to-end check where relevant.`,
    `At most ${workers} Instant workers can run concurrently. Split independent work; serialize overlapping writes. Use unique short IDs t1, t2, … and list each prerequisite ID once in dependsOn, earlier tasks only. Use at most ${MAX_INPUTS} dependencies per task and intermediate summaries to join more results. No time-based waits. Do not invent permissions, model choices or side effects.`,
    'Return action "continue". Its reply must be a JSON string encoding only {"tasks":[{"id":"t1","task":"…","verify":"…","dependsOn":[]},{"id":"t2","task":"…","verify":"…","dependsOn":["t1"]}]}. Do not add worker assignments or status fields.',
    'Only for read-only information tasks where a small nonempty JSON object is itself the requested deliverable, you may add "resultFormat":"json-object" and specify the required fields in task. This opts into an automatic format check only. Omit it for changes, actions, tests, claims of success or anything needing judgment; these require review.',
    `Limit task to ${MAX_TASK_CHARS} characters, verify to ${MAX_CHECK_CHARS}, and the entire reply to ${MAX_PLAN_CHARS}. If the scope cannot be preserved within those bounds, request clarification instead of dropping requirements.`
  ].join('\n');
}
