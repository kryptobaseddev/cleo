---
id: t15922-take-over-dead-holder
tasks: [T15922]
kind: fix
summary: Take over a task from a killed holder without waiting for its lease to expire.
---

`cleo claim <id> --take-over` was refused for up to 30 minutes when the agent holding the task had been killed, and only `--force-claim` was offered. It now works once the holder's recorded process is proven gone and it has been silent for five minutes, or six after its last lease renewal. The audit log keeps the previous holder and the proof. The old session, its notes and its other claims are left alone. A holder that runs, or that nothing proves dead, is still refused, and the refusal says why, when the lease expires and what to run next. `cleo start` and `cleo pivot` follow the same rule.
