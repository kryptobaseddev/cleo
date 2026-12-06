---
id: maintain-watchdog
tasks: [T14751]
kind: feat
summary: "cleo briefing and cleo doctor report overdue or failing BRAIN maintenance: overdue age, last attempt, last failure and whether the scheduler unit is installed"
---

A store whose `cleo maintain` attempts stopped, or never started, now shows up
within a day instead of months later.

- `cleo briefing` adds one `W_MAINTENANCE_OVERDUE` or `W_MAINTENANCE_FAILING`
  line when the store has no complete attempt in the last 24 hours (never
  maintained included) or its newest attempt failed, and nothing when healthy.
- `cleo doctor` adds a `brain_maintenance` check with the same detail and the
  fix command, `cleo maintain`.
- A maintain visit that fails before it can write an attempt row records the
  failure in `.cleo/maintain-last-failure.json`, so the watchdog still shows it.
- The scheduler unit is checked at `~/Library/LaunchAgents/io.cleocode.maintain.plist`
  (macOS) and `$XDG_CONFIG_HOME/systemd/user/cleo-maintain.timer` (Linux).
