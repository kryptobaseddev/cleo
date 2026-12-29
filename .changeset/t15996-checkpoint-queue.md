---
id: t15996-checkpoint-queue
tasks: [T15996, T16198]
kind: fix
summary: Warn when a lead checkpoint cannot fit its PR listing.
---

Saving a long checkpoint explains when the automatic PR list or its comparison does not fit and how to shorten the action while keeping every hold. Briefing, the lead board and resume flag incomplete evidence. Check the current revisions with `cleo session board --lead --prs`.

Earlier versions omitted the listing for a single open PR. Those checkpoints can appear partial until the next save.
