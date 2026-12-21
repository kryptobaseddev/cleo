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
  (`packages/core/src/identity/signing-broker.ts`, `peer-credentials.ts`, `keychain-store.ts`, `crates/worktree-napi/src/lib.rs`):
  leads, workers, and verifiers each receive a distinct Ed25519 keypair in
  broker RAM (zeroized on revoke/close; never written to disk or same-user
  keychain). At spawn, native adapters (interactive/detached leads and workers)
  gate the child behind a core-scratch-backed pre-exec barrier
  (`createSpawnExecGate` via `allocateScratch`/`releaseScratch`) so the root
  `(rootPid, rootStartTime)` is registered before target exec and killed on
  registration failure; Orca workers spawn under the Orca app (never descending
  from the lead) and are refused (`E_SIGNING_UNAUTHORIZED`) until post-launch
  registration binds them. On every signing or registry request, the broker
  resolves exact OS socket peer credentials `(pid, uid)` (macOS `lsof` kernel
  socket pointer + native `worktree-napi` `proc_pidinfo(PROC_PIDTBSDINFO)`
  microseconds with zero tolerance and no `python3` dependency; Linux
  space-safe `/proc/self/fd` + `/proc/net/unix` + bidirectional `ss` peer inode
  verified against `/proc/<pid>/fd` + monotonic `/proc/<pid>/stat` field 22)
  and walks `pid -> ppid -> ...` to the nearest registered ancestor (keeping
  revoked roots tombstoned so lingering children receive
  `E_SIGNING_SESSION_REVOKED`, never falling back to lead). Lead
  `revokeSession` is scoped strictly to the lead's own child sessions. No
  bearer token is ever placed in env (`CLEO_SIGNING_BROKER_SOCKET` is purely an
  address).
- **Broker lifecycle across interactive leads, detached leads, Orca leads, warm daemon, and Orca workers**
  (`lead.ts`, `lead-records.ts`, `warm/daemon.ts`, `spawn-ops.ts`, `orca-execution.ts`, `claude-code/spawn.ts`):
  each lead hosts one broker in a private `0o700` directory with its socket at
  `0o600`, registers interactive/detached/Orca leads on `leadBroker`, survives
  CLI exit for `--detached` leads (`spawnDetachedSigningBroker` + `watchRoot`),
  installs `SIGINT`/`SIGTERM` cleanup on interactive leads, and verifies
  `brokerStartTime` before sending `SIGTERM` during `reapDeadLeads`. The warm
  daemon retains its full in-process broker handle in RAM. Native and Orca
  worker dispatches forward `CLEO_SIGNING_BROKER_SOCKET` and register the
  worker's root PID with the broker.
- **No env-unset owner bypass; visible unattested marking; T15381 owner severity CLI**
  (`gate-audit.ts`, `validation/engine-ops.ts`, `severity-attestation.ts`, `tasks/add.ts`, `tasks/update.ts`, `cleo/cli/commands/{add,update}.ts`):
  missing agent env (`env -u CLEO_AGENT_ROLE -u CLEO_SIGNING_BROKER_SOCKET`)
  means `unattested` — NEVER owner. Unattested gate writes are explicitly
  labelled `unattested` in both `.cleo/audit/gates.jsonl` and
  `task.verification.attestation` (visible in `cleo show --full`) and never
  counted as signed agent acts (global attestation enforcement policy belongs
  to T15384). Severity attestation removes the shared
  `.cleo/keys/cleo-identity.json` fallback entirely and wires `ownerCaller`
  through `tasks/add.ts`, `tasks/update.ts`, and `cleo add|update --severity`
  so brokerless human owners continue to authenticate via the T15381 enrolled
  owner key.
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
