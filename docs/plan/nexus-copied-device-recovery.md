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
## Implementation sequencing and cross-process safety gate

An in-place credential-only change is not sufficient: the canonical device store is read by unattended and foreground consumers. A recovery command cannot guarantee the "no sync" contract just by omitting cloud calls itself. Implement the following together before making the command available:

| Source location | Required behavior |
|---|---|
| `packages/core/src/cloud/nexus-device.ts`: `makeEntrySchema`, `mapSecrets`, `NexusDeviceStore.update`, `applyEnrolIntent` | Versioned recovery record with old origin/user/device/credential CAS, fresh identity and intent owner, phase, and sealed fresh private keys/token. Persist it atomically under the same device lock; do not add it as an unvalidated loose field because secret leaves would not be mapped. Store the stale sealed old evidence separately with owner-only permissions and explicit retention; not in `retired`. Do not expose the fresh credential from ordinary reads. Unknown format must refuse rather than downgrade. |
| `packages/core/src/cloud/nexus-enrol.ts`: `loginToNexusDevice`, `prepareInTx`, `prepare`, `store`, `upgradeNexusSession`, `ensureNexusDeviceCredential` | Explicit, owner-authorized copied-device flow only. Select an exact local old ID and account; verify old E2 reply is 401 `credential-revoked` / `revokedReason=reenrolled`, not a generic 401 or timeout. Confirm a fresh session's E2 owner matches the local entry; enforce pending-slot refusal and CAS old credential before writing intent. No ordinary login, upgrade or credential acquisition allowed while recovery pending. Do not use the existing replace/retire path or normal login account setup. Recheck exact intent before E1 and before saving; check issued and E2-confirmed device ID, credential ID and owner. |
| `packages/core/src/cloud/nexus-logout.ts`: `retryNexusDeviceEnds` and explicit logout | Pending recovery must not trigger E9/E10 on the copied ID or mutate it as a side effect of retry. Require explicit post-recovery cleanup of a fresh identity only; never enqueue old ID. |
| Device rotation and all consumers of `currentBearer` or `current` | Audit direct reads as well as the common ensure function; a fresh pending credential remains quarantined. Refuse rotation, signing, migration and new login while recovery intent is active. |
| `packages/core/src/cloud/nexus-vault.ts`: global target's `canonicalGlobalReplicaBinder().ensure()`, project target's `nexusDeviceId === conn.deviceId`; `packages/core/src/sentient/daemon-entry.ts`: minute `autoCloudSync` tick | Persist a per-origin/account recovery hold before enrolling. The hold must stop foreground and background sync, including the global stream, before any local replica binding/lease/write. Fresh account-only identity verification does not release the hold. Release each sync/relay attachment only through a separate verified operator action. Test already-running workers and restart; do not assume passing an empty project context prevents background work. |

### Recovery state machine

`none → intent persisted → fresh E1 issued/unknown → fresh E2 verified → independent account identity, sync and mail holds retained → explicit scoped attachment`.

The canonical stale credential must remain untouched until fresh credential and matching E2 are durable, and the hold must be durable even across process death or downgrade. Correctness depends on server E1 re-enrollment semantics: after a lost E1 acknowledgment, reauthenticate with the same owner and retry exactly the newly created UUID + keys; do not automatically choose another identity after a conflict. The same-ID retry must never touch the old copied ID. An ambiguous response stays on hold. Concurrent regular login, rotation, logout, or automatic sync is refused before a network call. If any precondition changes, refuse without state mutation; a fresh server-side ID already issued is reported for owner review.

### Additional executable gates before enabling recovery

- Interleave recovery with ordinary E1, logout/revoke, credential acquisition, session upgrade, daemon tick, and global vault binding. Assert no E1 on old ID, no E9/E10, no project/replica APIs, no local binding changes while held.
- Inject a crash after fresh intent write, E1 dispatch, fresh token write, and E2 confirmation. Restart and prove exact same new identity survives; a foreign account cannot advance it. Recovery state is sealed and neither old nor new credential is surfaced via diagnostics.
- Prove that a still-active A credential, an untyped refusal, or an unreachable network cannot start B recovery; existing pending/retired/race slots fail closed.
- Check older installed builds cannot silently ignore a recovery hold and consume the new credential; until this is covered keep fresh credentials quarantined rather than publishing them to the canonical store.
- For metadata-only diagnosis, `NexusDeviceStore.listIdentityMetadata()` can compare stored IDs without reading machine-key material. Its slot flags indicate file contents, not active server authorization. A CLI renderer can expose that exact projection, not sealed/raw entries.

The metadata-only store method is a diagnostic foundation, not an implemented recovery command. In-place recovery remains blocked pending the cross-process gate and compatibility coverage above.


## Implemented quarantine foundation (not a recovery command)

This follow-up introduces a narrow **canonical device-store** hold. It writes a version-2 quarantine envelope using the existing lock, no-follow 0600 atomic replacement, fingerprint fence, file fsync and directory fsync, preserving all existing sealed credential fields. Normal unheld files continue to use version 1. The held file is deliberately rejected by older version-1 readers; a loose unknown flag alone would not stop those readers. The internal hold setter accepts exactly one account and exact old UUID/credential ID, refuses pending slots, and repeats idempotently with unchanged bytes. A future caller must prove stale credential and owner first; this branch exposes no CLI command to activate or release a hold.

New ordinary device-store get/list/update, device login, session upgrade, credential acquisition and E1 dispatch refuse the held file. Default account status will not probe a leftover session; vault target resolution rechecks before auto-binding the global replica or minting a project key. The synthetic copied-device fixture uses a stale B and a live A, holds B, reopens its store and exercises these credential gates without auth/API calls. It asserts A's one live credential remains unchanged.

**Limits:** this foundation is not the full recovery gate. Already-open connections, older binaries that already cached credentials, legacy session-only mode, relay enrollment and any direct credential consumers outside the normal device-client path still need fencing. Old cached stale device credentials should already fail server-side, but that is not a guarantee that older processes cannot perform local writes. Do not activate a real hold until upgraded daemons/foreground processes are drained or proven fenced; do not publish fresh canonical credentials, restore, rebind, or release holds until that coverage is complete. The version-2 envelope has no release path by design in this slice. It is not permission to manually edit a live store.
