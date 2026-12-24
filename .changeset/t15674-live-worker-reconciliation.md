---
id: t15674-live-worker-reconciliation
tasks: [T15674]
kind: fix
summary: "Show a returning lead which task each live Orca worker is doing, and which saved workers are new, missing, finished, retired or unverifiable."
---

A returning lead running `cleo session board --workers` now sees which task each live Orca worker is doing, and which workers are new, missing, finished, retired or impossible to verify. A worker that exited without a saved report is listed as `released, no report`, and coverage counts it instead of reading `complete`.
