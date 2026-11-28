---
id: git-write-graceful-kill
tasks: [T14676]
kind: fix
summary: "a timed-out git write no longer leaves a stale .git/index.lock that fails the next git call"
---

`boundedExecOptions` SIGKILLs a sync exec at its timeout, which skips git's
own signal handler that removes `.git/index.lock` and ref locks. The next git
call in that repository then failed with "File exists".

Git calls now go through `execGitSync` (or `boundedGitExec` for `spawnSync`)
from `@cleocode/paths`. `isGitWriteInvocation` classifies the arguments: a
write runs under a small `node` supervisor that sends SIGTERM at the timeout,
so git removes its locks, and SIGKILL after a 5-second grace period if git
ignores it. A read runs git directly with `GIT_OPTIONAL_LOCKS=0`, so it never
takes the index lock a `status` refresh would. The worktree package's
`gitSync`/`gitSilent` and core's `runGitWithLockRetry` use it, so every
caller of those helpers is covered (`branch -D`, `worktree add`/`remove`/
`prune`/`lock`/`unlock`, `sparse-checkout`, release `add`/`commit`/`tag -d`/
`revert`/`push`, `fetch`, `config`, `rm --cached`). A test fails on any raw
`execFileSync`/`spawnSync('git', …)` whose literal arguments are a write.

A failure names the git command, never the supervisor, and a supervisor
timeout carries `code: 'ETIMEDOUT'`. A command killed by another signal kills
the supervisor with the same signal.

`runGitWithLockRetry` no longer deletes `index.lock`. Its timed-out git got
SIGTERM and removed its own lock, and a lock still there may be a live one
another process (an IDE, a concurrent commit) took, so a timeout names the
lock as possibly stale and removes nothing. A lock-conflict retry never
deletes the lock that blocked it either.

`isGhTimeout` now keys on `ETIMEDOUT` only, since the kill signal is SIGKILL
and a bare SIGKILL or SIGTERM comes from some other killer.
