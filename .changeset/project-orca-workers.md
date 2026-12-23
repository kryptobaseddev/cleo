---
id: project-orca-workers
tasks: [T15592]
kind: feat
summary: "Inspect active local Orca workers from the project board without knowing a run ID."
---

Use `cleo session board --workers` or `cleo_session_board` with `workers=true`.
Check coverage and liveness before following up. Only exact current Cleo records
supply task IDs. Unbound dispatches remain visible and participate in cursor
checks. A corrupt worker record makes coverage partial and keeps peer bindings.
Repeat a complete read with its cursor to detect changes.
The query neither takes over a role nor sends work to any terminal.
