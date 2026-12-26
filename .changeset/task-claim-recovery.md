---
id: task-claim-recovery
tasks: [T15810]
kind: fix
summary: "Claim, start and pivot identify the claim holder and explain how to recover expired leases and claims left by ended or orphaned sessions."
---

Leads and orchestrators can run the audited `cleo claim <id> --take-over`
and record why without asking the owner. Only forcing a live claim held by
a live session requires an owner decision. Upgrade refreshes the installed
instructions with this rule (D11307).
