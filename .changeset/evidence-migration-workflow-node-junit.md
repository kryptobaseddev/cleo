---
id: evidence-migration-workflow-node-junit
tasks: [T14927]
kind: feat
summary: "testsPassed now has routes for migration-only changes (a dry-run receipt), workflow-only changes (a green push run on main) and node:test suites (JUnit output mapped to test files)"
---

Changes with no test file of their own needed an owner override for
`testsPassed`. Three evidence routes now cover them:

- **Migration-only change.** `test-run:` accepts a migration dry-run receipt:
  `{"kind":"migration-dry-run","command":["<tool>","migrate","--dry-run"],"exitCode":0,"migrations":[{"path":"…sql","sha256":"<hex>"}],"startTime":<epoch ms>}`.
  It stands only when every changed path is a migration artifact (a `.sql`
  file under a `migrations/`, `migration/` or `migrate/` directory or a
  drizzle folder whose `meta/_journal.json` exists on the base branch, or
  drizzle's journal and numbered snapshots; source code in such a directory is
  not one), and the change adds or edits at least one `.sql`. Its command must run a known migration tool with a dry-run switch, and
  it must name every changed artifact with the sha256 of its bytes,
  which must match the file on disk. It is also bound like any other report: it
  must be fresh, and its tree identity is re-checked at `cleo complete`.
- **Workflow-only change.** `ci-run:<runId>` accepts a green `push` run, on the
  default branch, of a workflow the task changed, in which at least one job
  ran. Workflow-only is judged from the diff of the implemented commits or PR,
  not the declared files, and re-derived at `cleo complete`. Push runs of every changed
  workflow satisfy `testsPassed` on their own. A repeat-run `ci-run:` still
  never does.
- **node:test.** Output from `node --test --test-reporter=junit` is read
  (top-level testcases, nested describes, node's summary comments), and each
  test maps to its `file`. Before this, that output was refused for its nested
  `<testsuite>` elements. TAP names no files, so a refusal that finds no test
  files now points to the JUnit reporter.
