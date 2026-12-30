---
id: t16087-audit-row-domains
tasks: [T16087]
kind: feat
summary: "the sync catalog names the class of an audit row by the domain of its command"
---

- `tasks_audit_log` has a row route on `domain`: audit rows of session, memory,
  sticky, attention and orchestrate commands, and of commands that only change
  settings of a person or a computer, are `portable-personal`. Audit rows of
  tasks, checks, docs, playbooks and releases stay `portable-project`. Rows
  without a domain are task history and stay `portable-project`.
- A new command domain fails the table gate until it has a class. Audit rows of a
  removed domain, such as `conduit`, and of an unknown one are `portable-personal`.
- `@cleocode/core/sync/merge` exports `syncRowClass`, which a device and a server both
  ask for the class of a row, with shared cases in `vectors.json`: no domain, an
  unknown one, and a change that leaves the domain out.
- A session that is resumed after a crash or in a new conversation is recorded
  with the domain `session`.
