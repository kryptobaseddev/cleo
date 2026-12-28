---
id: warm-context-reads
tasks: [T15847]
kind: perf
summary: 'cleo briefing, session status and docs fetch are answered by the warm CLI daemon when one runs.'
prs: [3607]
---

The installed launcher and the Node client both use it. Recovery, a disputed
conversation, grade audits, overdue claim renewals and a damaged or replaced
store still go to the direct CLI. A queued request can fall back to the direct
CLI until it accepts dispatch; after that it is never run twice. Retrieval
logging and startup bookkeeping run after the reply, and warm.log names any of
that work dropped at the request deadline.

cleo briefing now always gives the same answer about vector search, warm or
direct. It waits for its embedding provider before it searches memory; until
now the provider was sometimes registered too late.
