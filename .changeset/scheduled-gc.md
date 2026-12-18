---
id: scheduled-gc
tasks: [T15069]
kind: feat
summary: "Garbage collection runs on a schedule by policy: safe classes are archived to a GC trash with receipts, and work that could be lost goes to the owner as a question"
---

GC no longer waits for a human sweep. The lazy census child that ordinary read
commands start (niced, budgeted, never in CI, under vitest or in a git hook) and the
GC daemon's daily cron now run `runScheduledGc` at most once every 6 hours per
machine, under a 30 s budget and a 200-item-per-class cap; a run cut short is marked
`partial`.

Each class has a policy (`GC_CLASS_POLICY`):

- safe-auto: expired CLEO temp and leaked test directories (moved into
  `<cleoHome>/gc/trash/<runId>/`, undoable with the `mv` in the receipt), GC trash
  older than 7 days (purged), and proven-redundant worktrees of finished tasks (the
  census, as before);
- needs-approval: worktrees of finished tasks the disposal proof kept (dirty,
  untracked or unpushed work). They become one owner question per project, listed by
  `cleo briefing` and answered with `cleo ask answer <id> --option ...`. Only
  "Archive and remove" lets a later run dispose of them, through the disposal engine
  with `force` (a `refs/cleo/archive/` ref plus a patch before removal); "Keep them"
  stops the question for those paths. An approved item stays approved until it is
  handled, so a deadline or the item cap leaves the rest for the next run.

Every removal writes an intent line to `<cleoHome>/gc/receipts.jsonl` before it starts
and its receipt (bytes, where it was archived, the command that undoes it) after. The
census child gives GC its own hard exit 90 s past the GC deadline, and the machine-wide
classes and each project's approvals take separate claims. The last run (what it removed,
freed and archived, and the approval state) is kept in `<cleoHome>/gc/scheduled.json`
and shown by `cleo gc status` and `cleo gc --report` (`lastScheduledRun`).

`cleo ask` questions may now park no task (`askOwnerUnparked`); answering one records
the answer without resuming a task, and `ownerAnswerOption` reads the chosen option
back.
