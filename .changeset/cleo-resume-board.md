---
id: cleo-resume-board
tasks: [T14919]
kind: feat
summary: "cleo resume prints the whole project board in one call: every open task by state class with its last evidence, branch or PR head, blocker and owner wait, plus the merge queue, owner questions, stalled jobs, agents to respawn and their spawn commands"
---

A fresh agent that knows only the project path no longer has to read a dozen
lane handoffs to find the work.

- `cleo resume` groups every open task (uncapped, so a store past the
  briefing's 2,000-row cap is covered) into active, paused, waiting-on-owner,
  blocked, ready and proposed, each with its last gate evidence, local
  worktree branch and head, the open PR naming it, unfinished dependencies and
  a `cleo orchestrate spawn` command for ready and paused work. Pages are
  bounded (`--limit` up to 500, `--state`) and keyset-paged (`--cursor`
  takes the page's `nextCursor`); coverage reports total, returned and
  truncated.
- Counts per status, per state class and per epic are SQL aggregates over
  the whole store; rows are read only for the page, with only the columns
  the board shows, and dependency readiness reads ids and statuses only.
- The merge queue is read as a dry-run merge train (heads, review state, CI
  state); `--no-prs` skips GitHub. Owner questions, background jobs no live
  executor holds, agents whose claim lapsed or whose session ended, and the
  newest ended sessions' handoff notes complete the board. A source that
  fails is named in `warnings`; the rest still stands.
- `cleo briefing`, `cleo session start` and `cleo session resume` carry the
  compact aggregate summary (`resume`: counts, the first items to respawn,
  answer or start, and the `cleo resume` pointer), never the board itself.
