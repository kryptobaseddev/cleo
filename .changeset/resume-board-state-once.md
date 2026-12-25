---
id: resume-board-state-once
tasks: [T15806]
kind: perf
summary: "cleo resume and cleo briefing classify open tasks once for board counts, previews and task pages"
---

Each read uses one claim timestamp and one SQLite statement for the board
counts, waiting groups, restart and ready lists, and selected task page.
Recovery that changes claims or ends early triggers a fresh read.
