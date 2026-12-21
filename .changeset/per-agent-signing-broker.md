---
id: per-agent-signing-broker
tasks: [T15383]
kind: feat
summary: "per-agent session signing identities, in-memory signing broker with peer-bound one-time token exchange, fail-closed signing, child token scrubbing, and 0600 O_NOFOLLOW key verification"
---

Replaces the single shared project signing key model with per-session Ed25519
signing identities held strictly in memory by a signing broker:

- **In-memory signing broker with one-time bootstrap exchange & OS peer binding**
  (`packages/core/src/identity/signing-broker.ts`, `peer-credentials.ts`, `keychain-store.ts`):
  leads, workers, and verifiers each receive a distinct Ed25519 keypair in
  broker RAM (never persisted as an agent-readable file or same-user-readable
  keychain secret; `OsKeychainKeyStore` refuses Linux and shared-runtime ACLs
  with `E_SIGNING_KEYCHAIN_UNSUPPORTED`). `registerSession` mints a single-use,
  short-lived `CLEO_SIGNING_BOOTSTRAP_TOKEN` (60s TTL) that must be exchanged
  once over the broker's `0o600` Unix socket (`exchange`), binding a short-lived
  `sessionToken` (15m TTL) to the caller's OS peer `(pid, uid)`. Registry reads
  (`listIdentities`, `getIdentity`, `lookupByPubkey`) require an authenticated
  caller. The broker starts from `orchestrateLead` and `serveWarmDaemon`.
- **Fail-closed audit & severity signing** (`gate-audit.ts`, `severity-attestation.ts`,
  `validation/engine-ops.ts`): `appendSignedGateAuditLine` and
  `prepareSignedSeverityAttestation` fail closed with `E_SIGNING_BROKER_REQUIRED`
  when no signing broker is active, never falling back to `.cleo/keys/cleo-identity.json`.
  `validation/engine-ops.ts` signs gate audit lines when a broker is configured,
  and `verifyAuditHistory` auto-resolves the live broker registry for attribution.
- **Child spawn token hygiene across every spawn path** (`spawn-ops.ts`,
  `packages/adapters/src/providers/shared/signing-env.ts`, `claude-code/spawn.ts`,
  `claude-code/lead-mcp.ts`, `codex/spawn.ts`, `shared/cli-spawn.ts`, `orca-execution.ts`):
  every spawn path strips `CLEO_SIGNING_ADMIN_TOKEN`, `CLEO_SIGNING_TOKEN`, and
  `CLEO_SIGNING_BOOTSTRAP_TOKEN` before spawning a child, and `orchestrateSpawn`
  never leaks signing tokens into JSON `worktreeEnv`, argv, or logs.
- **Strict `0600` + `O_NOFOLLOW` + `isFile()` verification on remaining key files**
  (`key-permissions.ts`, `cleo-identity.ts`, `docs-audit.ts`, `gate-runner.ts`):
  checks `.cleo/keys/cleo-identity.json`, `.cleo/audit/.audit-secret`, and
  `<cleoHome>/keys/evidence-cache.key` via `O_RDONLY | O_NOFOLLOW` + `fstat` on
  every load; non-`ENOENT` errors propagate rather than overwriting existing keys.
- **Honest security limit**: when agents run under the same OS user account, a
  separate OS user per agent remains the only hard isolation guarantee against
  OS-level process tracing; fail-closed signing, in-memory-only broker keys,
  peer-bound one-time exchange, and token hygiene are what this enforces.
