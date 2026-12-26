---
id: t15463-goal-delegation
tasks: [T15463]
kind: fix
summary: Preserve and validate autonomy.delegate in goal/v1 contracts
---

Core now retains delegated `rebase` and `bless` acts and shows them in the
worker's system block. Invalid entries produce the same diagnostics as
open-goal. Contracts without delegated acts render exactly as before.
