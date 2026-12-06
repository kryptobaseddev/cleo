---
id: filer-is-task-author
tasks: [T14718]
kind: fix
summary: "a task filed by a coordinator now has a recorded author: cleo add records the filing session and agent id, so a non-author verdict no longer needs a manual cleo claim"
---

`cleo review verdict` refused every verdict on a task nobody had claimed with
"has no recorded author", because `cleo add` never recorded who filed the task
even though review authorship already counted the creating session.

- `cleo add` now records the caller's bound CLEO session and `CLEO_AGENT_ID` as
  the task's provenance, and the `task_created` audit row carries the session.
- Review authorship counts the filer's session and agent id, so a reviewer who
  is neither the filer nor a claimant records its verdict, and the filer can
  never review the task.
- Tasks filed before this change still need `cleo claim` from the delivering
  session.
