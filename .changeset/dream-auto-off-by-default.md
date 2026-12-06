---
id: dream-auto-off-by-default
tasks: [T13058]
kind: fix
summary: "Automatic dream runs are off by default (brain.dream.auto); memory consolidate needs --apply"
---

Any automatic Dream A (`runConsolidation`) or Dream B (`runDreamCycle`) run
could hard-delete memory rows, rewrite narratives and evict candidates. Until
the dream safety work lands, they no longer start on their own.

- New switch `brain.dream.auto` (default `false`). `checkAndDream` (the Dream A
  entry the sentient daemon tick and the opportunistic briefing trigger call)
  and `runDreamCycle` (Dream B) check it themselves, so no host can bypass it.
  A skipped run reports why: `checkAndDream` returns the reason as
  `skippedReason`, Dream B returns an `auto-off` outcome, and
  `cleo memory dream --status` shows `autoDreamEnabled` and
  `autoDreamSkippedReason`. Set `brain.dream.auto: true` to restore automatic runs.
- `cleo memory dream --status` is a read: it now exits 0 and reports an
  overdue cycle in `isOverdue`, exiting 1 only when the status cannot be read.
  With automatic runs off, overdue is the expected state.
- Session end no longer starts consolidation: the fire-and-forget
  `consolidation-session-end` hook is removed (D11255).
- `cleo memory consolidate` is destructive, so a bare run now refuses, writes
  nothing and says why; pass `--apply` to run it, as `cleo memory dream`
  already requires.
