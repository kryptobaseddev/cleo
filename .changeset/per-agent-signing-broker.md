---
id: per-agent-signing-broker
tasks: [T15383]
kind: feat
summary: "per-agent session signing identities, a non-file signing broker (Unix socket and OS keychain), and strict 0600 key-file verification on every load"
---

Replaces the single shared project signing key model with per-session Ed25519
signing identities held by a signing broker:

- **Per-agent signing identities & broker (`packages/core/src/identity/signing-broker.ts`, `packages/contracts/src/signing-identity.ts`)**:
  leads, workers, and verifiers each receive a distinct Ed25519 keypair bound
  to their authenticated `(sessionId, agentId, role)` at spawn. Every signing
  call authenticates via a 256-bit single-session capability token (`CLEO_SIGNING_TOKEN`);
  the broker refuses cross-session signing (`E_SIGNING_SESSION_MISMATCH`),
  unprivileged registration/revocation (`E_SIGNING_ADMIN_REQUIRED`), and revoked
  or tampered tokens.
- **Non-file private key storage (`packages/core/src/identity/keychain-store.ts`)**:
  private seeds live strictly in broker memory (`MemorySigningKeyStore`) or the
  host OS keychain (`OsKeychainKeyStore` via macOS `/usr/bin/security -i` or
  Linux `secret-tool`), never as agent-readable files on disk.
- **Spawn & audit integration (`packages/core/src/identity/session-signing.ts`, `packages/core/src/orchestrate/spawn-ops.ts`, `packages/core/src/tasks/gate-audit.ts`)**:
  when a signing broker is active, spawns provision a child-only signing token
  and scrub `CLEO_SIGNING_ADMIN_TOKEN`; `verifyAuditHistory` attributes signed
  gate audit entries to one registered session and rejects forged cross-agent
  signatures.
- **0600 verification on every load (`packages/core/src/identity/key-permissions.ts`, `cleo-identity.ts`, `gate-runner.ts`)**:
  remaining key files are verified as exact `0o600` (and non-symlink) on every
  load and refused by default or repaired via `{ repairPermissions: true }`.
