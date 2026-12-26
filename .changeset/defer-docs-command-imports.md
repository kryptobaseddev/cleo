---
id: defer-docs-command-imports
tasks: [T15800]
kind: fix
summary: "Reduce cold startup work for docs fetch, docs list, next and worktree list"
---

Document reads skip the viewer server, changeset parser and write handlers.
Task ranking and worktree listing also skip unrelated startup registrations.
Command help, validation and document output stay the same.
