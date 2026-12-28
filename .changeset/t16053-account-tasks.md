---
id: t16053-account-tasks
tasks: [T16053]
kind: feat
summary: Tasks that belong to no project, with cleo account-task from any directory
---

`cleo account-task list|show|add|update|complete|cancel` keeps tasks that belong
to no project. They live in the global store and the home stream carries them to
every device of the account. Finishing one needs a note or link (`--result`),
cancelling one a reason. `--if-match <updatedAt>` refuses an edit on an outdated
version and names the current one. Project commands never read or write them.
