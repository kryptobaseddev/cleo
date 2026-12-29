---
id: t14400-prune-worker-records
tasks: [T14400]
kind: feat
summary: Closed worker records are pruned by age and count
---

Every worker CLEO starts leaves a record, and nothing removed the closed ones. Each new start now removes up to 200 closed records that are older than 30 days, or beyond the newest 500 once they are a day old and their result has reached the lead. An open record, one with unread or uncounted mail, an undelivered Orca report and an Orca worker of an open task stay.
