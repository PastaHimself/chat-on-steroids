# Instant Mode

Use `/instant` to break one idea into small tasks with checks. A reasoning model
proposes the plan. After you approve it, the app sends each ready task to an
Instant worker. You do not have to type the next message after every step.

## Before you start

- Use the desktop build and **matching browser extension from this fork**. If you
  updated the extension, reload it and refresh your ChatGPT tabs. Connect
  [Core and the browser bridge](setup.md). In **Workspace → Permissions**, check
  that **Sub-agents** is enabled.
- Under **Settings → Goal & Loop**, choose a **Goal, Loop and Plan model** and a
  reasoning level other than Instant. This command uses a separate ChatGPT planner
  even if ordinary plan generation uses an API provider. Your account also needs
  an Instant choice in the model picker. Refresh models if the list is missing.
- Use **Normal → Instant** in the composer’s mode menu, or type `/instant`.
  On the blank new-chat screen, choose an existing main chat in the dialog.
  If there are none yet, send a normal message first to create one. Worker and
  helper chats can’t own an Instant run. Use plain text
  without attachments, skills or message edits. For file tasks, use an approved
  project folder. Instant is unavailable with app-wide **Read-only** mode or
  **Isolate new workers in Git worktrees**. Keep those protections if you need them.

## Try it

In the composer, enter:

```text
/instant Check whether README.md and package.json name the same license.
Read only. Extract each license separately as a small JSON object.
Compare the two results and cite both locations.
```

If a Skill also has the name `instant`, choose **Instant** from the slash menu.
Typing `/prompt instant` selects the Skill instead.

1. Set **Workers at once**. The default is two when available. Choose one to run
   sequentially, or up to the configured limits (at most eight). In this example,
   two workers can do the lookups together. The comparison needs **both** results.
   Each assignment gets a fresh worker chat. A limit of two means two at a time,
   not two for the whole plan.
2. Select **Create plan**. This sends your idea to the planner, not to workers.
   Check the tasks, the **After** dependencies and each **Check**. Use **Edit**
   to change the request or worker count and generate a new plan. Check that the
   plan preserves every constraint and that parallel tasks will not edit the same
   file. A draft expires after 30 minutes.
3. Choose **Approve and start**. To start later, set **Start later** in your
   computer's local time within the next 24 hours and choose **Approve and schedule**.
   This sets the earliest start, not a guaranteed delivery time or a recurring
   schedule. Keep the desktop app and paired browser available.
4. Close the dialog to keep working. Reopen the **Instant** status row to see
   progress, review evidence, pause, resume or cancel. There is one active run
   per chat. Closing the dialog does not stop it.

## What unlocks the next message?

A worker must finish the assigned task and submit a matching report. A progress
message saying “done” does not count. The plan shows which check applies:

- **Automatic check** is for small information requests where a JSON object is the
  deliverable. These workers can use Core file reads, searches, image viewing and
  worker status/finish, not commands or edits. The app checks the format, not
  whether the values are true. A well-formed but incorrect license name can still
  pass. Inspect the sources before relying on the comparison.
- **Waiting for you** means the result needs judgment. Compare the report with
  the required check. Choose **Accept result** only after verifying the work,
  or **Reject result** to block the run. A worker's report is not permission
  to perform extra actions.

After a check passes, the app automatically queues the next eligible assignment.
Short excerpts of prerequisite reports provide context. Keep outputs concise:
a plan has up to 24 tasks and each task can depend on up to three earlier tasks.
For larger comparisons, group results into intermediate steps.

## If work stops

- **Pause** stops the queue from assigning more work. A worker already assigned
  a task may still open and send its message. **Resume** restarts the queue.
- **Cancel** also denies new permission to send those pending messages. Work
  already authorized can still run. Neither action undoes changes.
- **Blocked**: inspect the reports and worker chats before cancelling or starting
  another run. The app does not automatically resend a message whose delivery
  is uncertain.

If the queue is waiting for a worker slot, it will try again when capacity is
available. Per-chat and global limits under **Settings → Workers** still apply,
including **Chats working at once**.

Instant names the choice in ChatGPT's picker; the provider
may route individual requests differently. Planning and workers use normal
account limits. Lower usage, lower cost and faster completion are not guaranteed.

## Offline check

With dependencies installed as described in [Contributing](../CONTRIBUTING.md):

```sh
npm test -- test/instant-acceptance.test.ts
```

The acceptance test uses a temporary local store and simulated ChatGPT responses.
It does not demonstrate live account model selection, browser delivery or cost.
