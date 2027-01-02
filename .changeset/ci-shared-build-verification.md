---
id: ci-shared-build-verification
tasks: [T15793]
kind: perf
summary: "CI reuses the Ubuntu build for CLI verification and release readiness"
---

CI checks package outputs, the CLI shebang and startup budgets on the Ubuntu
build it shares with downstream jobs. Post-build Checks runs release readiness
on that artifact for pull requests and merge groups. The separate macOS cold
build still runs whenever the platform matrix selects it.
