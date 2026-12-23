---
id: briefing-untaken-mail
tasks: [T14956]
kind: fix
summary: "Flag unread work on idle agents and reuse the project warning for up to ten seconds."
---

The startup briefing and session start point to missing AgentMBX alerts.
The short-lived cache holds only project warning summaries. Mailbox access
and lead authority still require live checks.
