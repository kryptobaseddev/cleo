---
id: t15915-merge-retry-budget
tasks: [T15915]
kind: fix
summary: Keep a large queue of GitHub retries from stalling task completion after merge
---

The merge sweep checks the oldest due retries first and reserves time to
judge the pull requests it has fetched. Deferred entries keep their retry
state. Task closure still requires the same CI and review evidence.
