---
id: t16196-unverified-lead-seat
tasks: [T16196]
kind: fix
summary: "When AgentMBX lost sight of the lead but still keeps its lease, cleo resume, the lead board and the startup hook now say the seat is unverified, with the reason and the time it was last confirmed, instead of stale. An unverified seat is neither proof that the lead runs nor a free seat. A lead that is truly stale still reads stale."
---
