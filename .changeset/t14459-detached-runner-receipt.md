---
id: t14459-detached-runner-receipt
tasks: [T14459]
kind: feat
summary: "no-hands detached leads can park a scoped task question, prepare an exact receipt and relay only the verified signed owner choice"
---

The runner allows only the explicit question request, relay and MBX-owner
answer verbs. It checks current admitted detached lead and mailbox holder,
exact own epic/decision and bounded request arguments before execution.
The core rechecks scope inside the task/receipt transaction. Detached guidance
continues unrelated work while the task is parked; an unavailable signer
does not authorize a default or a native prompt acknowledgement.
