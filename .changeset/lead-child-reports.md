---
id: lead-child-reports
tasks: [T15798]
kind: fix
summary: "Show changed child tasks on lead recovery even when the saved action and PR heads still match."
---

Read the task IDs in `reviewChildTasks` for recent reports under the open
project roots. The lead view keeps instructions separate from worker notes.
An incomplete list prevents reuse of the previous board.
