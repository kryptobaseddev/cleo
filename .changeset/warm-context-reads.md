---
id: warm-context-reads
tasks: [T15847]
kind: perf
summary: "Serve briefing, session status and docs fetch through the warm CLI daemon"
---

The installed launcher and Node client use a running daemon for these reads.
Recovery, grade audits and overdue claim renewals still run directly.
A queued request can fall back to the direct CLI until it acknowledges dispatch.
After that it waits for the daemon without retrying. Retrieval logging and
startup maintenance run after the response.
