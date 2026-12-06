---
id: maintain-watchdog
tasks: [T14751]
kind: feat
summary: "cleo briefing and cleo doctor report overdue or failing BRAIN maintenance: overdue age, last attempt and last named failure"
---

A store whose `cleo maintain` attempts stopped, or never started, now shows up
within a day instead of months later.

- `cleo briefing` adds one `W_MAINTENANCE_OVERDUE`, `W_MAINTENANCE_FAILING` or
  `W_MAINTENANCE_NO_STORE` line when the store has no complete attempt in the
  last 24 hours (never maintained included), its newest attempt failed, or it
  has no readable store; nothing when healthy.
- `cleo doctor` adds a `brain_maintenance` check with the same detail and the
  fix command, `cleo maintain`, plus the steward unit's own line (T14750) when
  the unit is not working; the briefing leaves the unit to that line alone.
- A maintain visit that fails before it can write an attempt row (no store,
  `E_BRAIN_STORE_MISSING`, or a store that cannot be opened) records the
  failure in `.cleo/maintain-last-failure.json`, so the watchdog names it.
- Both stay read-only: the attempt rows are read through a read-only open, and
  `cleo doctor` on a project with no `cleo.db` no longer creates one.
