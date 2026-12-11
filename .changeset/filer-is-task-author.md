---
id: filer-is-task-author
tasks: [T14718]
kind: fix
summary: "review authors are the task's claimants plus the session and agent named by the PR's Cleo-Session and Cleo-Agent commit trailers, so an unclaimed implementer is an author and the lead that filed a task can still record its verdict"
---

`cleo review verdict` refused every verdict on a task nobody had claimed with
"has no recorded author", and an implementer that never claimed its task was
not an author at all.

- The managed commit-msg hook stamps `Cleo-Session:` and `Cleo-Agent:` trailers
  from `CLEO_SESSION_ID` and `CLEO_AGENT_ID`. A task's review authors are its
  claimants plus the identities those trailers name on the PR's commits, so the
  implementer's own verdict is refused even without a claim.
- Filing a task is not authoring it. `cleo add` records the filer as provenance
  (and on the `task_created` audit row), but the filer is never an author, so a
  lead that files a task records its verdict as before.
- `cleo complete` no longer replaces the session a task was created in; it fills
  it only when none was recorded.
- With no claim and no trailer, the verdict is still refused with a fix naming
  `cleo claim`. A PR whose commits cannot be read is refused.
