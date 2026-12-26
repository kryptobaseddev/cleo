---
id: route-group-kills-guard
tasks: [T14909]
kind: fix
summary: "the remaining bare process-group kills (suite reaper, stop dispatch, hook runner, census, spawn wrapper, tool cache) go through the safe-signal guard, and a test fails on any new bare one"
---

suite-reaper killPgidGracefully read its pgid from an ownership file, so an empty read (0 or 1) or a stale own-group id would have signalled the runner; it now refuses unsafe pgids before any signal. stop-dispatch-entry, hooks/project-runner, hygiene/census and tool-cache use killProcessGroup, and spawn-wrapper's two group kills use the new canSignalGroup (they keep their own ESRCH and EPERM handling). A guard that fails to load in bounded-git is now logged once and the git child is still killed. The confusables generator emits the committed, formatted module itself, so its test compares bytes without a scratch file or an npx biome call. resources/__tests__/no-bare-group-kill.test.ts scans shipped source and fails on any process.kill(-pid, signal) without the guard.
