---
id: cloud-rotate-pending-first
tasks: [T14881]
kind: fix
summary: "cleo cloud rotate tries a pending credential first, sends E8 once, and reports a rotation-conflict as E_NEXUS_CREDENTIAL_COMPROMISED"
---

Follow-ups from the #3125 review of `cleo cloud rotate` (contract §2.5). A rerun with a
pending credential now tries it first through E2 (`GET /v1/whoami`) and promotes it with the
credential id E2 reports, so a rerun after the old credential's 10-minute grace window
completes the rotation instead of failing with `E_NEXUS_ROTATION_UNCONFIRMED`. When the server
refuses both the pending and the current credential, the pending one is dropped and the command
asks for a new login. E8 is sent once (`maxAttempts: 1`), never retried automatically. A 409
rotation-conflict fails with `E_NEXUS_CREDENTIAL_COMPROMISED` (the unused
`E_NEXUS_ROTATION_CONFLICT` code is removed) and keeps the current credential.
