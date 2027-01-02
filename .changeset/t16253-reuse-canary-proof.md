---
id: t16253-reuse-canary-proof
tasks: [T16253]
kind: perf
summary: A stable release skips its test publish when a canary of the same commit already passed it
---

A stable release published a release candidate, waited for npm and tested it, even when a canary of the same commit had just passed the same checks. For v2026.12.20 that round took 22 minutes. Canary runs now keep their test receipt, and a stable release that finds a passing one for its commit publishes directly. Without a receipt it can read, the full round runs as before.
