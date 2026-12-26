---
id: ci-unit-shard-hang-guard
tasks: [T14902]
kind: fix
summary: CI unit shards that hang are killed after 10 silent minutes with the hung test file named, instead of running to the 55-minute job timeout and losing the log
---

The unit-test wrapper (scripts/ci-flaky-quarantine.mjs run) now watches vitest's output. A run that prints nothing for 10 minutes is killed with its whole process group and reported as hung, naming the test files still running (new scripts/vitest-hang-reporter.mjs) and the process table; a hang is not retried. The Run unit tests step also has its own timeout-minutes (45, 80 on macOS), below the job's, so the job can still upload reports and keep its log. Every job in ci.yml now has timeout-minutes, enforced by scripts/__tests__/ci-unit-hang.test.mjs.
