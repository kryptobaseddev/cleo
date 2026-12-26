---
id: mcp-hub-phase1-6d-lifecycle-parity
tasks: [T14847]
kind: feat
summary: "cleo-rpc and stdio MCP expose the full task + verification lifecycle (16 more ops: claim, unclaim, start, stop, update, assignee, plan, current, depends, completion.evaluate, check gates, pipeline stage gates) with caller-session binding, required idempotency keys and the PR 3104 JWKS nits"
---

Unified MCP Hub Phase 1.6d.

- Registry: `mcpExposed: true` on `tasks.claim`, `tasks.unclaim`, `tasks.start`,
  `tasks.stop`, `tasks.update`, `tasks.assignee`, `tasks.plan`, `tasks.current`,
  `tasks.depends`, `tasks.completion.evaluate`, `check.gate.status`,
  `check.gate.set`, `check.verify.explain`, `pipeline.stage.status`,
  `pipeline.stage.gate.pass` and `pipeline.stage.gate.fail`. `check.gate.set`,
  `pipeline.stage.status`, `pipeline.stage.gate.pass`/`fail` and `tasks.depends`
  now declare their real params, so `tools/list` publishes accurate schemas.
- `CLEO_RPC_REMOTE_OPERATIONS` grows from 10 to 26 (`sentient.*` stays off).
  Every remote mutate op now needs an `idempotency_key` (`idempotency-key-required`).
  Param-less ops refuse any params, `check.gate.set` refuses `runTyped` remotely,
  and `tasks.claim` `agentId` / `check.gate.set` `agent` /
  `pipeline.stage.gate.pass` `agent` must equal `caller.agent_label`.
- New `resolveSession` option: the host maps a remote caller to a CLEO session,
  which is set as the dispatch `sessionId` and installed as the connection
  session, so claims and focus land on the caller, never the host's ambient
  session. Session-bound ops without one are refused with `session-unbound`.
- `allowedSenderKeyIds` accepts a sync or async getter
  (`() => nexus.getAllowedSenderKeyIds()`) so rotated relay kids work without a restart.
- Nexus JWKS: the 64 KiB key-set cap is enforced while streaming `res.body`
  (bytes, with a `text()` fallback), and `cleo_rpc_grant_v1` requires a signed
  `grant_id` that matches the envelope.
- Review hardening (PR 3105): `check.gate.set` refuses `tool:`, `callsite-coverage:` and
  `deploy:` evidence over cleo-rpc (`remote-command-execution-forbidden`) and any
  unparseable or non-string evidence, and refuses a caller-supplied `sessionId`;
  `tasks.update` is session-bound (status `active` takes a claim lease); a resolved
  session id must be a live, active session row (`isSessionLive`, default a store
  lookup) or the op is refused with `session-unbound` instead of falling back to the host's
  env or terminal session; an omitted `agentId` / `agent` defaults to
  `caller.agent_label`; whitespace-only or padded `idempotency_key` / `rpc_id` are refused.
