---
id: cloud-rotate-device-credential
tasks: [T14873]
kind: feat
summary: "cleo cloud rotate rotates this machine's Cleo Nexus device credential through E8"
---

There was no sanctioned way to rotate a Nexus device credential. `cleo cloud rotate`
mints a new `cnx_d1_` token locally, stores it as pending under the device-store lock
before any call, sends E8 (`POST /v1/devices/self/credential/rotate`) with only its
sha256 hash, then promotes it to current with the returned credential id and uses it
once so the server ends the old credential's grace window. A 409 rotation-conflict
drops the pending token and fails with `E_NEXUS_CREDENTIAL_COMPROMISED`; no answer keeps it,
so running the command again tries the pending token first, then replays it. Output carries only masked
previews and the new credential id, never a token.
