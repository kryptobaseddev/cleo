---
id: t15749-worker-partial
tasks: [T15749]
kind: fix
summary: "Flag incomplete worker recovery and page older releases without changing assignments."
---

The worker board now reports partial coverage when it cannot verify earlier Orca assignments or when more than ten reported releases exist. Follow the command in `finishedOmitted` to read the next ten releases. These reads do not settle workers or reap leads.
