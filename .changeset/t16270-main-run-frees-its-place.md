---
id: t16270-main-run-frees-its-place
tasks: [T16270]
kind: perf
summary: A failed main CI run ends itself, and a leftover release branch no longer fails the version PR
---

Main runs one CI run at a time, and a run that had already failed kept the next commit waiting until its last job was done. It now stops its remaining jobs. The final CI job no longer queues for a runner behind the job that files flaky tests. After a release, the job that opens the CHANGELOG and version PR reuses or replaces a leftover `release/v<version>` branch when no person's commit would be lost, and otherwise names the command that fixes it.
