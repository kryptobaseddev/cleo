---
id: lead-assignments-at-end
tasks: [T15617, T15619]
kind: fix
summary: "Retain an ending session’s assignment history and recover lead checkpoints with a local readiness check."
---

A session end releases its claims as before. History includes lapsed leases
still assigned when the session ended, including on lead exit or reaping. The next briefing can show
up to eight prior task IDs in a compact preview. Read the full last session
or project handoff to recover the rest. Check the current board before
acting on any historical task. Its dependencies and holder can change.

A saved instruction such as `verify /api/ready.` survives recovery alongside
its holds. The checkpoint still refuses qualified PRs, repository overrides
and competing numbers.
