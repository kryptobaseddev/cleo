---
id: t16368-scratch-report
tasks: [T16368]
kind: feat
summary: "cleo gc --report shows what large agent scratch folders hold and what deleting them really frees."
---

Each large folder in a Claude Code scratchpad is listed by session and helper:
what deleting it frees now, what copies inside it share, what a local snapshot
or a file elsewhere holds, its `du` size, whether it is live, dead or unknown and
why, store copies, key files by name, and git checkouts with work found nowhere
else. Nothing is deleted. `--budget-ms` allows more time for measuring. Worker
start text now says how to treat scratch folders.
