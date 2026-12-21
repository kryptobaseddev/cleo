---
id: doctor-spotlight-high-churn-paths
tasks: [T15350]
kind: feat
summary: "add read-only macOS Spotlight indexing audit across CLEO, agent, and dev-cache paths in cleo doctor"
---

Adds `cleo doctor spotlight`, integrates machine-wide Spotlight checks into
`cleo doctor system` and `cleo doctor`, and replaces the inconsistent
`kMDItemFSName`-only query with a two-signal measurement
(`mdfind -onlyin <path> -count 'kMDItemContentType == "*"'` paired with
`mdls` sample verification):

- Audits `~/Worktrees.noindex`, `<cleoHome>`, the legacy worktree root,
  `~/.local/share/cleo*`, `~/.local/share/agentmbx`, CLEO scratch, and
  dev-tool caches (`~/.npm`, `~/.cargo`, `~/Library/Caches`,
  `~/Library/Developer`, `~/.claude`, `~/.codex`).
- Reports per-path indexed status and measured counts alongside live `mds`,
  `mds_stores`, and `mdworker_shared` CPU and RSS totals (and adds `mds` to
  `cleo doctor system`'s indexer CPU check).
- Stays strictly read-only: prints exact Spotlight Privacy, `sudo mdutil -E /`,
  and verification instructions for the owner without running privileged
  commands or modifying system settings.
- Reports `{ supported: false }` on non-macOS platforms without invoking macOS
  binaries.
