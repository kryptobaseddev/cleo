---
id: t16352-goal-unproven
tasks: [T16352]
kind: fix
summary: cleo goal status says when the continuation is unproven
---

A goal could show "running" although the harness never ran its Stop hook. While no Stop has arrived, `cleo goal status` now says in `continuationWarning` that the continuation is unproven, and for Codex names the trust step in `/hooks`. The status word itself is unchanged.
