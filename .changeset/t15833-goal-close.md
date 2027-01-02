---
id: t15833-goal-close
tasks: [T15833]
kind: fix
summary: Goal close runs typed acceptance gates and explains missing test, QA and signing evidence.
---

Goal close rechecks typed gates against the task before completion. When independent test or QA evidence is still required, each task lists the missing verification commands. Agents can diagnose signing broker access with `cleo doctor goal-runtime`.
