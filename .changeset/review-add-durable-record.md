---
id: review-add-durable-record
tasks: [T14925]
kind: feat
summary: "cleo review add <task|pr> --verdict met|unmet --head <sha> --file <path> records a reviewer's verdict and review file durably; cleo review check lists it"
---

A reviewer without a mailbox used to leave its verdict in a temp file that a
reboot deleted. `cleo review add` records the verdict, the commit it judged
and the reviewer's own session and agent as a `review.record` task audit row,
and stores the review file's bytes as a blob attachment on the task (labelled
`review-record`, read back before the row is written). `cleo review check`
lists the records for the PR and the task under `records`, each with `onHead`.
A record never counts toward a merge: counted verdicts still come from
`cleo review verdict` against the review packet.
