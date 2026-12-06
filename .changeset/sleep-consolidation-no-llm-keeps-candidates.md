---
id: sleep-consolidation-no-llm-keeps-candidates
tasks: [T13063]
kind: fix
summary: "Sleep consolidation (dream Step 10) with no model answer keeps every prune candidate and reports degraded instead of evicting them all"
---

With no LLM credential, or when the model call failed, Step 10's prune step
evicted every stale low-quality candidate and the run still reported
`ran: true`, as if a model had judged them.

- Prune evicts only what a model answer allows: with no usable answer every
  candidate is kept and `pruneStale.degraded` is `true`.
- `runSleepConsolidation` returns `degraded: true` when the run was attempted
  but no model call returned content; `runConsolidation` carries it as
  `sleepConsolidation.degraded` and logs that the run was degraded.
- The structural fallback rules are documented in the module header of
  `sleep-consolidation.ts`: prune keeps everything, merge still merges pairs at
  or above the embedding threshold through its reversible supersede chain, and
  pattern and insight synthesis write nothing.
