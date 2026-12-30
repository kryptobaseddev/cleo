---
id: t16534-run-tree-ends
tasks: [T16534]
kind: fix
summary: A stopped cleo run ends every process it started before it frees its slot
---

A run that was stopped at its memory ceiling, by a signal or because its parent died sent SIGKILL only while the command itself still ran. A busy worker that never handled SIGTERM outlived the command and kept growing. `cleo run` now waits until the process group and every descendant it saw has ended, also one with a new parent, and sends SIGKILL after 5 seconds. Each one is checked by pid and start time first. The next `cleo run` finishes the stop when the runner itself was killed.
