---
id: find-bare-task-id
tasks: [T14862]
kind: fix
summary: "cleo find T123 and cleo find 123 return that task as an id match instead of an empty list"
---

Agents typed cleo find T852, got nothing, and fell back to listing 500 tasks (reproduced on 2026.12.4).
A query that is exactly one task id now resolves that task (searchType id). A bare id that names no
task, a text query, --exact, --fuzzy and --field behave as before; --id keeps its prefix match.

