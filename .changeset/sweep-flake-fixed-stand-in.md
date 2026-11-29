---
id: sweep-flake-fixed-stand-in
tasks: [T14696]
kind: fix
summary: "the merge sweep lets a later green main run stand in when the merge commit failed only on tests a later reviewer-verified PR changed and proved flaky, and names that PR in its reason"
---

A merge commit whose CI failed on a test that a later PR proved flaky and
fixed could only close through a local whole-affected test run or an owner
override. The sweep's refusal was right but had no way to accept the proof. A
later green main run now stands in when all of these hold:

- every failing job on the merge commit failed on named tests only, with no
  crash or escaped error;
- a PR merged into the default branch after the merge commit changed each
  failing test file;
- a task one of its `Closes:` / `Refs:` lines names has met non-author reviewer
  verdicts on the PR's head for every criterion the line names;
- that task's own description or criteria, or those verdicts' reasons, name
  each test by file and full describe chain. The PR's title and body never
  count, since any PR could mention a flake it did not fix.

The stand-in must include every proving PR and pass the same test files (in
the same vitest project) in the same job; a later run that skipped them is
passed over. A green run from before the fix merged never stands in. A test
no verified PR names, a proving PR that has not merged, or a stand-in that did
not run the file still refuses. The recorded `ci:` atom keeps each test and its
proving PR (`flakeFixedFailures`), and the sweep's `closed` reason names them.
