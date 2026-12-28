---
id: t16053-account-tasks
tasks: [T16053]
kind: feat
summary: Tasks that belong to no project, with cleo account-task from any directory
---

`cleo account-task list|show|add|update|complete|cancel|reopen` keeps tasks that
belong to no project. They live in the global store and the home stream carries
them to every device of the account; no project stream does. Finishing one needs a
note or link (`--result`), cancelling one a reason. `--if-match <version>` refuses
an edit on an outdated read. A closed task stays closed across devices until
`reopen`. Project commands never read or write them.

Upgrade CLEO on every device before using them, and restart long-running CLEO
processes: an older version holds these tasks back until it is upgraded.
