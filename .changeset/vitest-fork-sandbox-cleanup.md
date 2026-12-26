---
id: vitest-fork-sandbox-cleanup
tasks: [T15062]
kind: fix
summary: "test runs no longer leave a cleo-vitest-fork-* directory in the temp dir; cleo gc temp prunes the ones already there"
---

`vitest.setup.ts` made one sandbox per test file and never removed it: Vitest
stops its forks with SIGTERM, so no exit hook ran. 8,824 had piled up under
`/private/tmp` on one machine.

- Each fork now removes its sandbox in its last `afterAll`, after a passing or
  a failing file.
- `cleo gc temp` also prunes `cleo-vitest-fork-*` directories by age (a fork
  killed mid-file still leaves one), and takes `--temp-dir` to scan a temp
  directory other than `os.tmpdir()`. Clear the backlog with
  `cleo gc temp --temp-dir /private/tmp --max-age-hours 48 --dry-run`, then
  run it again without `--dry-run`.
- `cleo gc temp` refuses, with `E_VALIDATION`, a `--max-age-hours` that is not
  a positive finite number (a NaN age used to prune every match) and a
  `--temp-dir` that does not resolve inside `os.tmpdir()`, `/private/tmp` or
  CLEO's temp root.
