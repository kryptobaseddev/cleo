---
id: per-agent-signing-broker
tasks: [T15383]
kind: feat
summary: "per-agent process-tree-bound signing identities, in-memory signing broker, exact OS peer resolution, fail-closed agent signing, and 0600 O_NOFOLLOW key verification"
---

Replaces the single shared project signing key model with per-session Ed25519
signing identities held strictly in memory by a signing broker and bound to
each agent's verified OS process tree (zero bearer tokens in env):

- **Process-tree-bound in-memory signing broker**
  (`packages/core/src/identity/signing-broker.ts`, `peer-credentials.ts`, `keychain-store.ts`):
  leads, workers, and verifiers each receive a distinct Ed25519 keypair in
  broker RAM (zeroized on revoke/close; never written to disk or same-user
  keychain). At spawn, native adapters gate the child behind a pre-exec barrier
  (`createSpawnExecGate`) so the lead registers `(rootPid, rootStartTime)`
  before target exec and kills the child on any registration failure (never
  swallowing errors). On every signing or registry request, the broker resolves
  exact OS socket peer credentials `(pid, uid)` (macOS `lsof` kernel socket
  pointer + kernel `proc_pidinfo(PROC_PIDTBSDINFO)` microsecond start times
  with zero tolerance; Linux space-safe `/proc/self/fd` + `/proc/net/unix` +
  bidirectional `ss` peer inode verified against `/proc/<pid>/fd` + monotonic
  `/proc/<pid>/stat` field 22, failing closed without guessing) and walks
  `pid -> ppid -> ...` checking exact start time on every hop. An unregistered
  child of a lead (`hop > 0`) never inherits lead identity (only the exact lead
  process at `hop === 0` signs as lead), and lead `revokeSession` is scoped
  strictly to the lead's own child sessions. No bearer token is ever placed in
  env (`CLEO_SIGNING_BROKER_SOCKET` is purely an address).
- **Broker lifecycle across interactive leads, detached leads, warm daemon, and Orca**
  (`lead.ts`, `lead-records.ts`, `warm/daemon.ts`, `spawn-ops.ts`, `orca-execution.ts`):
  each lead hosts one broker in a private `0o700` directory with its socket at
  `0o600`, surviving CLI exit for `--detached` leads
  (`spawnDetachedSigningBroker` + `watchRoot`), installing `SIGINT`/`SIGTERM`
  cleanup on interactive leads, and verifying `brokerStartTime` before sending
  `SIGTERM` during `reapDeadLeads`. The warm daemon retains its full in-process
  broker handle in RAM. Native and Orca worker dispatches forward
  `CLEO_SIGNING_BROKER_SOCKET` and register the worker's root PID with the
  broker.
- **No env-unset owner bypass; fail-closed agent signing with T15381 owner path**
  (`gate-audit.ts`, `validation/engine-ops.ts`, `severity-attestation.ts`):
  missing agent env (`env -u CLEO_AGENT_ROLE -u CLEO_SIGNING_BROKER_SOCKET`)
  means `unattested` — NEVER owner. Severity attestation removes the shared
  `.cleo/keys/cleo-identity.json` fallback entirely and requires either an
  active signing broker or verified T15381 cryptographic `ownerCaller`
  authentication. Unattested gate writes are labelled `attestation: 'unattested'`
  (never counted as agent attestations and refused whenever attestation is
  required), while T15381 owner-approved writes continue to work.
- **Strict `0600` + `O_NOFOLLOW` + `isFile()` verification on remaining key files**
  (`key-permissions.ts`, `cleo-identity.ts`, `docs-audit.ts`, `gate-runner.ts`):
  checks `.cleo/keys/cleo-identity.json`, `.cleo/audit/.audit-secret`, and
  `<cleoHome>/keys/evidence-cache.key` via `O_RDONLY | O_NOFOLLOW` + `fstat` on
  every load; non-`ENOENT` errors propagate rather than overwriting existing keys.
- **Honest security limit**: when agents run under the same OS user account, a
  separate OS user per agent remains the only hard isolation guarantee against
  OS-level process tracing/debugging; process-tree-bound broker custody,
  start-time verification on every hop, fail-closed agent signing, and zero
  bearer tokens in env are what this enforces.
