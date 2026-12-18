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
  records counted verdicts under its own session, bound to the PR head. The
  author check still refuses it when it is an author. A shadow verdict, a
  dispatched session or a dispatched reviewer id still needs its dispatch and
  secret, so a request cannot reuse a dispatch identity.
- When `cleo orchestrate spawn` hands a task to a worker and the spawning
  session holds its place on the task only through a take-over of an expired
  claim, a `task_claim_dispatch` audit row marks it. The review author check
  then leaves that session out, unless it claimed the task another way, still
  holds it, or signed a commit on the PR.
