---
id: t15760-governed-runs
tasks: [T15760, T15761]
kind: fix
summary: "Show local governed runs during lead recovery even when Orca cannot answer."
---

The lead board and short resume show local run counts when space allows. Use `cleo session board --workers` or `cleo_session_board` with `workers=true` for individual attempts. A lease identifies a runner. Only a matching live worker registration can name its task. An observed checkout revision can change after launch. These reads never start or stop work.
