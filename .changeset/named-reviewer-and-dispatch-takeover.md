---
id: named-reviewer-and-dispatch-takeover
tasks: [T15055]
kind: fix
summary: "A reviewer named with cleo review request records verdicts without a dispatch, and a lead take-over of an expired claim made only to dispatch a worker no longer makes the lead an author"
---

A lead-reserved PR is never dispatched to a reviewer worker, and a lead that
took over an expired claim to dispatch a worker became an author, so no
identity could record verdicts (#3212, T14288).

- A reviewer named with `cleo review request <pr> --task <id> --reviewer <agent>`
  records counted verdicts under its own session, bound to the PR head, only
  when the request was made by a bound session that is not an author of the
  task. An author's request is refused, and a reviewer named only in the PR
  body or by an unbound caller gets no verdict path. Only the newest request
  row counts, so a withdrawn request is not revived by a later PR-body name. The verdict is refused
  when the reviewer is an author, or when any author session ran under its
  agent id. A shadow verdict, a
  dispatched session or a dispatched reviewer id still needs its dispatch and
  secret, so a request cannot reuse a dispatch identity.
- When `cleo orchestrate spawn` hands a task to a worker and the spawning
  session took the task over from an expired claim at most 10 minutes earlier
  and recorded nothing on the task since except claim and spawn steps, a
  `task_claim_dispatch` audit row marks it. The window runs from the take-over
  row, so lease renewals cannot stretch it. The marker records the task
  branch head the worker starts from. At review time it counts only when that
  head carried no commits of its own beyond the base at hand-off and every PR
  commit lies in recordedHead..prHead (checked by git ancestry, never by
  commit dates, which can be forged); otherwise the dispatcher stays an author. The review author check
  then leaves that session out, unless it claimed the task another way, still
  holds it, or signed a commit on the PR.
