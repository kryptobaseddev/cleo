---
id: sync-capture-triggers-not-reinstalled-on-open
tasks: [T15073]
kind: perf
summary: "Opening a store with sync capture on no longer drops and re-creates every capture trigger"
---

The open-time row-identity fill ran inside the trigger-suspending bracket on
every open, so each command, read-only ones included, dropped and re-created
all capture triggers (640 DROP/CREATE TRIGGER statements on a test store,
about 100 ms on the cleocode store). A store with nothing to fill and no
re-mint due now skips the bracket. The open also stops attempting an
`ALTER TABLE attachments` on every call (a version column is added only when
it is missing), skips the writer-lease and journal-index `IF NOT EXISTS`
bootstrap once those objects exist, and creates the per-connection row-uid
TEMP triggers on the connection's first identity write instead of at open
(re-created if a rollback removes them), and the nexus open skips its FTS
trigger and relation-weights DDL once those match, so `cleo show`, `find`,
`current`, `list`, `briefing` and `session status` run no DDL at all. `cleo show` p50 on the hot-commands bench fell from 843 ms to
723 ms.
