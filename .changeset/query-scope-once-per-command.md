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

Both commands now run inside one scoped query cache per invocation
(`withQueryCache` in `@cleocode/paths`), so `cleo done T1 T2 --plan` and the
budget re-reads of `cleo resume` share it: the first answer to a read-only git
or gh query is reused for the rest of the command, and nothing is cached
outside a scope. Any git write (a fetch included) and any project tool run
clears the scope. Only answers are kept: a git that timed out, was killed or
could not start, or a failed gh probe, is asked again. A second installed copy
of `@cleocode/paths` would only turn the cache off for its callers, and the
packed-install smoke now asserts the install resolves exactly one. The merged-PR lookup no longer probes `gh --version`
first; a gh missing from PATH still reports "gh CLI is not available on PATH".

On a copy of the cleocode store, `done --plan` spawns 17 child processes
instead of 30 and spends 178 ms instead of 341 ms in them.
