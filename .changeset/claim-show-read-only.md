---
id: claim-show-read-only
tasks: [T14863]
kind: feat
summary: "cleo claim show T123 (also claim status) reads a task's lease read-only, and the same query is the MCP tool cleo_tasks_claim_show."
---

Agents had no way to ask who holds a task or when the lease lapses: `cleo claim status T123` took "status" as a task id. `cleo claim show T123` now returns `{claimed, live, expired, secondsRemaining, heldByCaller, claim}` and never writes or creates a session. It is the new query operation `tasks.claim.show`, exposed over MCP and the hosted cleo-rpc remote.

claim show is now a pure read end to end: the read-side claim heartbeat skips
tasks.claim.show (a holder showing its own stale lease no longer extends it, and an
expired lease stays expired and reports live:false), and the caller's session is
resolved read-only, so no terminal-binding row is written. heldByCaller is null on an
unclaimed task.
