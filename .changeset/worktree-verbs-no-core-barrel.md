---
id: worktree-verbs-no-core-barrel
tasks: [T15074]
kind: fix
summary: "cleo worktree verbs no longer load the core barrel and its model SDKs"
---

The `cleo worktree` command and its dispatch domain imported
`@cleocode/core/internal`, so `cleo worktree list` loaded 2,361 modules, the
openai and anthropic SDKs among them. They now import each function from the
module that defines it. A gate 39 probe for `worktree list --json` forbids
the core barrel and model SDKs and caps the module count at 800.
