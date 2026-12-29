---
id: t16253-reuse-canary-build
tasks: [T16253]
kind: perf
summary: A stable release takes the build of a proven canary of the same commit instead of building again
---

When a canary of the same commit has already installed from npm and passed its checks, the stable release now also takes over its build. Version numbers, the CHANGELOG and every check after the build are done anew. If the build cannot be fetched, belongs to another commit or carries the canary's version, the release builds as before.
