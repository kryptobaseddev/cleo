---
id: warm-context-reads
tasks: [T15847]
kind: perf
summary: "Serve briefing, session status and docs fetch through the warm CLI daemon"
---

The installed launcher and Node client use a running daemon for these reads.
Recovery, grade audits and overdue claim renewals still run directly. Once a
request has been sent, a timeout reports failure without repeating the command.
