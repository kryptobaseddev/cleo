---
id: t16394-typed-gate-ci-reasons
tasks: [T16394]
kind: feat
summary: Any project's CI can prove typed vitest gates with one upload step, also for tasks merged before that step existed, and a waiting task says what is missing
---

The results file can name the job that ran the tests, so the artifact no longer needs this repository's shard names. A merge commit whose run kept no per-file results is judged by the newest later main commit that kept some, as long as the gate's test file did not change, and the receipt names that commit. A later commit with a red test job or unreadable results ends the search; no older green run stands in for it. The waiting reason names the cause: an argument that narrows the run, a missing job pattern, or missing results. `cleo req add` and `cleo req replace` warn at creation, and `pnpm --dir` gates can be proven.
