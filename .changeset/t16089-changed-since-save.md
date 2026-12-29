---
id: t16089-changed-since-save
tasks: [T16089]
kind: fix
summary: Lead resume names owner questions answered and decisions replaced since the action was saved
---

`cleo resume` and `cleo session board --lead` now list what changed after the lead saved its action: each answered owner question with its answer, and each replaced decision with its successor and its text, three at most with the total and the command to read it. When the action or a blocker cites a replaced decision, or any owner question was answered since, the action is no longer called checked and the reason names the successor or answer. A decision id such as D002 in a saved action is no longer refused as an unexpected number.
