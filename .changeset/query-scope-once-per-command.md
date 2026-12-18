---
id: query-scope-once-per-command
tasks: [T15078]
kind: perf
summary: "cleo done --plan and cleo resume ask each git or gh question once per command"
---

`cleo done --plan` ran 30 git and gh child processes, 13 of them repeats of a
question already answered (the toplevel, the worktree list, origin's default
branch, the task branch), plus a `gh --version` probe before every merged-PR
lookup. `cleo resume` read the worktree list twice.

Both commands now run inside a scoped query cache (`withQueryCache` in
`@cleocode/paths`): the first answer to a read-only git or gh query is reused
for the rest of the command, and nothing is cached outside a scope, so commands
that change the repository always see fresh answers. A `git fetch` during the
plan clears the cache. The merged-PR lookup no longer probes `gh --version`
first; a gh missing from PATH still reports "gh CLI is not available on PATH".

On a copy of the cleocode store, `done --plan` spawns 17 child processes
instead of 30 and spends 178 ms instead of 341 ms in them.
