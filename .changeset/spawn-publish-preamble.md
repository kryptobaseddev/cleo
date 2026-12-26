---
id: spawn-publish-preamble
tasks: [T14775]
kind: feat
summary: "the spawn preamble tells workers to run cleo worktree publish; orchestrate spawn --local-only --reason is the audited opt-out"
---

Work that only lives in a worktree is lost with the machine. The spawn preamble and the worktree setup block of the spawn prompt now tell every worker to run `cleo worktree publish` right after its first commit and after later ones; a task brief cannot turn that off. `cleo orchestrate spawn <id> --local-only --reason "<why>"` (reason of 10+ characters, refused without it) replaces the instruction with the reason and appends `.cleo/audit/spawn-local-only.jsonl`. T14775 AC4 (a publish failure marking the worker unsaved in `cleo orchestrate status`) is not part of this change.
