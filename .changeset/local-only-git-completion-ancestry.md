---
id: local-only-git-completion-ancestry
tasks: [T15353]
kind: fix
summary: "Local-only git repositories with zero remotes complete tasks with full scoped evidence using local default-branch ancestry and no PR lookup"
---

Repositories configured with zero git remotes (and zero remote-tracking refs) now resolve their default branch locally (`init.defaultBranch`, else existing `main` or `master`) through one shared resolver in `packages/core/src/git/base-ref.ts` (reused by `override-cap-setting.ts` and `ci-evidence.ts`), skip GitHub PR discovery, derive merged `--no-ff` and direct local-branch change sets from git ancestry, accept scoped post-merge `test-run:` evidence recorded on the local default branch at or after the merge commit without requiring a whole-suite run, and record `local-ancestry` mode on the completion receipt. Repositories with any configured remote keep existing rules and still fail closed on `gh` or network lookup failures.
