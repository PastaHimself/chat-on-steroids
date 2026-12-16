# Instant Mode

Open **Normal → Instant** in the composer, or type `/instant`. Write what you
want done, then choose **Create plan**. The reasoning model splits the work
into small tasks. No worker starts while you are drafting or reviewing.

## Start the work

- Check **Next scheduled message** to see what the first worker will be asked
  to do. Open **View full plan** to see the other tasks and their checks.
- If you started from the blank screen, select an existing main chat **after**
  planning. Instant won’t send a starter message or guess which chat to use.
- Choose **Approve and start**, or expand **Schedule for later** to set the
  earliest start in the next 24 hours. Keep the desktop app and paired browser
  available. This is not a guaranteed send time or a recurring schedule.
- Open the **Instant** status row to see the next queued assignment. If it
  depends on earlier tasks, it waits until they pass. Some checks need your
  approval; automatic JSON checks only check the format, not the facts.

## Settings

- **Settings → Workers → Maximum Instant workers** controls how many Instant
  workers can run at once. The default is two. Existing worker and chat limits
  still apply. The limit is not the total number of tasks in a plan.
- Under **Settings → Goal & Loop**, select a reasoning model for planning. Your
  ChatGPT model picker also needs to offer an Instant model.
- Enable **Sub-agents** under **Workspace → Permissions**, and use the matching
  desktop build and browser extension. Instant does not run in worker or helper
  chats, with app-wide read-only mode, or with isolated worker worktrees.

**Pause** holds new assignments. **Cancel** also blocks sends not yet authorized.
An already authorized send can finish; cancelling does not undo work. The queue
does not resend an assignment when delivery is uncertain.

Instant uses normal account limits. Lower usage, lower cost and faster
completion are not guaranteed. The offline checks do not prove live delivery.
