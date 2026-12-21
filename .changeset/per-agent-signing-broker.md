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
  keychain). At spawn, the lead registers the launched harness root process
  `(rootPid, rootStartTime)` with the broker. On every signing or registry
  request, the broker resolves exact OS socket peer credentials `(pid, uid)`
  (macOS `lsof` kernel socket pointer; Linux `/proc/self/fd` + `/proc/net/unix`
  + bidirectional `ss` peer inode verified against `/proc/<pid>/fd`, failing
  closed without guessing) and walks `pid -> ppid -> ...` checking process
  start time on every hop until reaching the nearest registered root.
  Consecutive `cleo` subprocesses from one worker sign as that worker;
  workers cannot sign as their lead or siblings; unregistered same-user
  processes and recycled PIDs with mismatched start times are refused.
  No bearer token is ever placed in env (`CLEO_SIGNING_BROKER_SOCKET` is
  purely an address).
- **Broker lifecycle across interactive leads, detached leads, warm daemon, and Orca**
  (`lead.ts`, `lead-records.ts`, `warm/daemon.ts`, `spawn-ops.ts`): each lead
  hosts one broker in a private `0o700` directory with its socket at `0o600`,
  surviving CLI exit for `--detached` leads (`spawnDetachedSigningBroker` +
  `watchRoot`) and removing its socket and private directory on lead exit.
  The warm daemon retains its full in-process broker handle (with admin
  capability in RAM). Native and Orca worker dispatches register the worker's
  root PID with the broker.
- **Fail-closed agent signing with separate owner CLI path**
  (`gate-audit.ts`, `validation/engine-ops.ts`, `severity-attestation.ts`):
  agent gate verifications and agent severity attestations fail closed with
  `E_SIGNING_BROKER_REQUIRED` when no signing broker is reachable (never
  warning and proceeding unsigned, and never falling back to
  `.cleo/keys/cleo-identity.json`). Human owner CLI paths without an agent role
  continue to work through the separate owner-key path (T15381).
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
