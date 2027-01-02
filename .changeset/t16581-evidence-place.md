---
id: t16581-evidence-place
tasks: [T16581, T15068]
kind: feat
summary: "One place for evidence: cleo save --evidence <task> makes and prints the folder of a task"
---

Every worker was told to keep evidence in "one named durable folder" and no text said which, so each
made its own. Texts now go on the task with `cleo docs add`. For anything that is no text,
`cleo save --evidence <task>` makes and prints `<CLEO home>/evidence/<project id>/<task id>/`.

The folder outlasts a restart and the scratch expiry, and stays out of sync, snapshots and bundles.
`cleo doctor` shows its size. The worker prompt, the helper hook, the skills and the always-loaded
text name it.
