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
- `runSleepConsolidation` returns `degraded: true` when the run made model
  calls and none returned content. A run with nothing to judge makes no call
  and is not degraded. `runConsolidation` carries it as
  `sleepConsolidation.degraded`, plus `sleepConsolidation.pruneDegraded` when
  prune got no usable answer while another step's call was answered, and logs
  either case.
- Prune sends at most 20 candidates to the model and now evicts only those it
  judged; candidates beyond the batch are kept for a later pass instead of
  being evicted unjudged.
- The structural fallback rules are documented in the module header of
  `sleep-consolidation.ts`: prune keeps everything, merge still merges pairs at
  or above the embedding threshold through its reversible supersede chain, and
  pattern and insight synthesis write nothing.
