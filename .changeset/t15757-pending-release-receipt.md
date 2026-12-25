---
id: t15757-pending-release-receipt
tasks: [T15757]
kind: fix
summary: "Keep pending mailbox release receipts when AgentMBX returns the ID separately."
---

Cleo can check a pending release even if the daemon changes its recovery message. Older daemons can still supply the exact lookup hint. Conflicting or malformed IDs leave the release unresolved.
