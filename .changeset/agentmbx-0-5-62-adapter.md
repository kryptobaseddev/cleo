---
id: agentmbx-0-5-62-adapter
tasks: [T14811]
kind: feat
summary: "AgentMBX adapter keeps receipt tokens, treats exit 5 as busy and retries it, waits under 2.5 s on claim and release, and adds inbox --owner-grant (0.5.62 or newer)"
---

`send` returns `receiptToken` and `duplicate` when AgentMBX prints them; a repeat answered `duplicate: true` keeps the token of the first answer for that idempotency key. The child runs with `MBX_BUSY_DEADLINE_MS=1800`; exit 5 (busy) is retried like a timeout when the send has a key. `claim` and `release` pass `--wait-ms 2000` (the CLI default of 5000 outlives CLEO's 3 s limit). `inbox(as, session, { ownerGrant: true })` runs `inbox --owner-grant` only on agentmbx 0.5.62 or newer and skips with a warning otherwise; exit 6 reads as "owner grant refused" and is never retried.
