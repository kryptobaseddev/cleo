---
id: session-end-continuation
tasks: [T14959]
kind: feat
summary: "cleo session end records a structured continuation (changed work, next actions, blockers, branches, worktrees, PR heads, decision and doc refs) that cleo resume and cleo briefing show to the next agent"
---

A session no longer hands off through one fragile free-text note.

- `cleo session end` takes repeatable `--changed`, `--next-action`,
  `--blocker`, `--branch`, `--worktree`, `--pr-head` and `--ref` flags, one
  item per value. They are stored in the session's handoff as `continuation`
  (trimmed, de-duplicated, at most 50 items of 500 characters per list), or
  `null` when none were given. `--note` stays optional.
- `cleo resume` shows it on each ended session in `continuity[].continuation`;
  `cleo briefing` carries it in `lastSession.handoff.continuation` and prints
  one line per list in the human view.
