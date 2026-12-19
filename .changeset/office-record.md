---
id: office-record
tasks: [T15167]
kind: feat
summary: "the office record: who owns what at every scope, with designation, claim and duty under the council rules; cleo office list and cleo office show"
---

An office is one ownership primitive for every scope: project, saga, epic,
task, reviewer seat, deputy and the orchestrator. It lives in the global
`cleo.db` as `office` and `office_event` (migration
`20261219170000_t15167-office`).

- Designation: a grant with an epoch and an expiry. Renewal reminders fall due
  7 days and 48 hours before expiry. A lapse keeps the holder ("lapsed, holder
  retained, owner prompted"); expiry is never a vacancy.
- Claim: succession offers and never assigns. The only way an office gains a
  holder is an explicit claim of an open offer at its epoch. The prior
  designee is offered first, and silence declines.
- Duty: judged from the oldest unacknowledged office item against a
  threshold (default 1 h), never from heartbeat. Idle with a growing backlog
  fails.
- An office no agent holds is shown as held by Cleo as caretaker.
- `cleo office list` and `cleo office show <scope>` report who owns what.
