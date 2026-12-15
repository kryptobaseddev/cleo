---
id: evidence-migration-workflow-node-junit
tasks: [T14927]
kind: feat
summary: "testsPassed now has routes for migration-only changes (a dry-run receipt), workflow-only changes (a green push run on main) and node:test suites (JUnit output mapped to test files)"
---

Changes with no test file of their own needed an owner override for
`testsPassed`. Three evidence routes now cover them:

- **Migration-only change.** `test-run:` accepts a migration dry-run receipt:
  `{"kind":"migration-dry-run","command":[...],"exitCode":0,"migrations":[...],"startTime":<epoch ms>}`.
  It stands only when every changed path lies in a `migrations/`,
  `migration/` or `migrate/` directory and the receipt names every changed
  migration. A `meta/` journal or snapshot does not need to be named. It is
  bound to the change like any other report: it must be fresh, and its tree
  identity is re-checked at `cleo complete`.
- **Workflow-only change.** `ci-run:<runId>` accepts a green `push` run, on the
  default branch, of a workflow the task changed. Push runs of every changed
  workflow satisfy `testsPassed` on their own. A repeat-run `ci-run:` still
  never does.
- **node:test.** Output from `node --test --test-reporter=junit` is read
  (top-level testcases, nested describes, node's summary comments), and each
  test maps to its `file`. Before this, that output was refused for its nested
  `<testsuite>` elements. TAP names no files, so a refusal that finds no test
  files now points to the JUnit reporter.
