---
id: safe-signal-group-kills
tasks: [T14907]
kind: fix
summary: "every process-group kill goes through one guard that refuses 0, 1, itself and its own group: bounded git and provider verification join worker cleanup"
---

The guard introduced for worker cleanup (T14906) now lives in packages/core/src/resources/safe-signal.ts as isSafeSignalTarget, ownProcessGroup and killProcessGroup. git/bounded-git.ts killTree and cleo-os provider-verification used a bare process.kill(-pid) and now use it. The worker-finish signal seam returns a boolean (no more boolean | void), and the sentinel test decides with its own check so a regressed guard fails the test cleanly instead of killing the runner.
