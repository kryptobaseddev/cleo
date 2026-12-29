---
id: t16622-missing-instructions
tasks: [T16622]
kind: fix
summary: cleo session start and cleo doctor say when an installed harness gets no CLEO instructions
---

- Codex does not expand the `@path` lines in a project's `AGENTS.md`, so on a new machine it got no CLEO instructions while `cleo session start` said "current". Session start and `cleo doctor` now say `missing` and name the harness. They only report; no file is written.
