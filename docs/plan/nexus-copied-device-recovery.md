# Copied CLEO home: independent Nexus device recovery (proposal)

## Failure and scope

A second physical computer can inherit the same device UUID and key material from a copied CLEO home. E1 normally reuses the stored device identity, so logging in on either copy can replace the other copy's credential. A `401 credential-revoked` with `revokedReason=reenrolled` proves replacement, but alone does not prove a copy. An independently checked local UUID matching a different active physical computer is the stronger diagnostic. Do not change the working device, claim mailboxes, or rebind a project to fix this.

## Existing path and limitation

`cleo login nexus --name` changes the display name, not the ID. `cleo logout nexus --revoke` burns the identity on the server and is not a copied-home recovery. The existing fresh-ID path (`replaceIdentity` in nexus-enrol.ts) is designed for specific E1 conflicts. `applyEnrolIntent` invokes `retireDevice`, which may queue old sign-outs/revocations; do not reuse that path blindly for a copied home. An isolated, initially empty CLEO home outside any project can obtain a distinct device UUID after explicit account sign-in, but that is a separate profile and does not recover the original installation's project state. No supported command for in-place copied-home separation is established here.

## Proposed first-class recovery

1. Add a read-only local identity diagnostic that emits the current account origin, device UUID, and whether enrollment is known, without unsealing or displaying credential/key fields. Compare with the authenticated owner fleet and ask which physical device the existing ID belongs to. Device names and host heartbeats are not proof of process or identity.
2. Provide an explicit recovery action (not an automatic ordinary login fallback). Require fresh authenticated owner approval, proof the stored credential is server-confirmed stale/reenrolled, and exact expected UUID/credential CAS. Refuse if unreadable state, unresolved current enrollment, pending rotation/sign-out/revoke, or ownership ambiguity. Do not revoke or sign out any credential for the old shared ID. Keep local stores and make a recoverable sealed backup, with no secret contents in output or logs.
3. Provision a new UUID and key pair for this physical machine through the normal authenticated enrollment path, separate from the old identity's retirement. Do not mutate the older active device or its key grant, and do not attempt to upgrade/reuse its credential. A lost response must remain an explicit unknown outcome; retry the same recovery intent idempotently, never mint an unbounded series of devices. Keep both local and server evidence on refusal.
4. Enroll only account/device identity. Run outside project work, suppress all automatic project link, push, pull, restore, snapshot and rebind operations. No replica retirement. Report the local project and relay re-enrollment separately and hold until exact project/store compatibility has passed isolated sync tests; do not let a fresh device automatically publish a copied AgentMBX mailbox under the old host identity.

## Release acceptance (disposable accounts and homes)

- Start with A enrolled; clone synthetic A home to B, then make A's credential current and B's stale. Confirm B read receives typed reenrolled refusal and local-ID-only diagnostic matches A. Assert no secrets output and no state mutation.
- Authorize B recovery explicitly; B receives a new UUID/key, A remains active with precisely its previous credential and successful authenticated read. Record the two different UUIDs and key fingerprints only. No old-device sign-out/revoke call. A and B's owner account membership remains same; a foreign account cannot confirm recovery.
- No project link, upload, pull, restore, replica rebind, retirement, or mailbox claim. Local task/doc/backup artifacts retain the same IDs, hashes and contents. The server's active projects and device A bindings are unchanged. B gets no wider grant than its explicit device profile.
- Test ordinary re-login of the same physical machine remains as before. Refuse on missing owner confirmation, active/unknown credential, wrong account, changed UUID/credential CAS, pending operation, unseal failure, and concurrent process. Simulate lost E1 response and reboot between local intent and server receipt; ensure one recovery ID, no duplicate enrollment or old-device mutations. Test platform parity (native macOS/Linux/Windows) and CLI output/error shape.
- After independent device recovery, separately test owner-scoped mail reachability and safe new project attachment on a disposable fixture. Do not infer a recovered mailbox, wake, or cloud sync from a new device ID.

This proposal does not implement recovery or establish that it is safe to repair any live syncing project.