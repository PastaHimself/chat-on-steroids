# Instant Mode

Choose **Normal → Instant** in the regular composer, or type `/instant` with
your idea. Type into the usual message box and use **Create plan**. The verified
Instant model acts as the prime and splits the work into small tasks. No worker
starts while you are drafting or reviewing.

## Start the work

- **Next scheduled message**, the task plan, and run controls stay in the
  chat, alongside the composer. The app does not open a dialog or ask you
  to pick another chat.
- **Approve and start** uses the chat you are in. On the New Chat screen, the
  same approval sends one brief setup message to open that chat in the selected
  project. Workers wait for the exact native receipt. If receipt is uncertain,
  no tasks start, and the same setup message is not resent.
- **Schedule for later** sets the earliest worker start in the next 24 hours.
  The desktop app and paired browser must be available. The first setup message
  in New Chat is not delayed; there is no recurring schedule.
- A dependent task waits until prerequisites pass. Some checks require your
  approval. Automatic JSON checks validate the format, not the facts. The
  prime can summarize finished results; its summary does not verify actions
  or approve new work.

## Planner and report tolerance

Instant models produce messy output. The app tolerates common variations
without weakening security:

- **Plan JSON**: unknown keys (status, priority, assignee, …) are stripped,
  not rejected. `readOnly` accepts `true`/`false`/`"yes"`/`"no"`/`0`/`1`;
  ambiguous values fail closed to read-only. Tasks are topologically sorted,
  so out-of-order dependency lists work. Cycles and missing references are
  still refused.
- **Decomposition**: build requests that produce a single large task are
  retried up to 3 times with specific structural feedback before being refused.
- **Malformed replies**: one fully received reply with invalid JSON or task
  fields can be requested again. An uncertain browser send is not repeated,
  and every new reply must pass the same plan and dependency checks.
- **Worker reports**: the `RESULT:` marker is found anywhere in the report,
  not just the first line. Leading/trailing prose and reordered
  `CHANGES:`/`VALIDATION:`/`BLOCKERS:` fields are tolerated. Reports up to
  8,000 characters are stored; longer DONE reports are truncated with a
  pointer to the worker chat while keeping their evidence lines. Long BLOCKED
  reports keep their actual blocker reason.

## Settings

- **Settings → Workers → Maximum Instant workers** controls the number of
  simultaneous Instant workers. The default is two workers plus one prime.
  Worker, chats-at-once and capacity limits still apply.
- Enable **Sub-agents** under **Workspace → Permissions** and use the matching
  desktop build and browser extension. Refresh the model list if it cannot
  confirm Instant. The prime does not borrow the separate Goal & Loop helper
  setting or fall back to a reasoning model. A running plan waits while a model
  refresh is in progress, then checks its original model again before continuing.
- Instant does not run in worker or helper chats, in app-wide read-only mode,
  or with isolated worker worktrees.

**Pause** holds new assignments. **Cancel** also blocks sends not yet authorized.
An already authorized send can finish; cancelling does not undo work. The queue
does not resend an assignment when delivery is uncertain.

ChatGPT controls availability and routing. Selecting its Instant lane does not
guarantee zero allowance use, lower cost, or faster delivery. Offline tests do
not establish signed-in behavior on every ChatGPT layout.
