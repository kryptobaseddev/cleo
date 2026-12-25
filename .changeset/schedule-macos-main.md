---
id: schedule-macos-main
tasks: [T15791]
kind: chore
summary: Run the full macOS unit suite on main every six hours and on demand
---

The macOS build and eight test shards now check the latest main commit at
01:41, 07:41, 13:41 and 19:41 UTC. Merges no longer queue this workflow.
Pull request checks and release prebuilds keep their existing triggers.
