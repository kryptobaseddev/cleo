---
id: crash-safe-sessions
tasks: [T14996]
kind: feat
summary: "a crashed or forgotten session closes itself with a derived continuation; the first mutation starts a session; cleo claim adopt takes over a dead session's claims"
---

Owner decision D11268: session start and session end are never required
agent steps, and a crash loses nothing.

- **Orphan close.** A session whose harness process is proven gone is closed
  by the next reconciling call: an unbound mutation or `cleo resume`. A
  session whose liveness is unknown (a provider session id with no process
  record, or no binding at all) is never closed, however long it was silent;
  it is reported under `recovery.kept` as `liveness-unknown`, as
  `session end --stale` keeps it. The handoff is written before the claims are
  released; when it cannot be, the session keeps every claim (none is released
  as stale either) and is reported under `recovery.failed`. `session end
  --stale` itself is unchanged: a worktree binding still keeps a session there.
- **Crash resume.** `claude --resume` / `codex resume` under the same provider
  id, harness kind and worktree keeps its session after a crash, through
  recovery: an audited `session_crash_resumed` receipt (dead harness, claims
  kept, binding generation) and a once-only `W_SESSION_CONTINUED` notice. The
  same id from another worktree or harness kind, a non-resumable provider, or
  a caller with no harness record never revives the session. Its continuation is derived from the audit log, the tasks it
  held, their branches, worktrees and commits since it started, and their
  linked PR heads; no note is read. Closing releases its claims exactly as a
  clean `session end` does, so the board reads the same either way.
- **Adopt.** `cleo resume` lists such sessions under `orphans` with the tasks
  they held that nobody has claimed since, each orphan offered once, and
  `cleo claim adopt <sessionId>` claims them all in one call. A target still
  active is closed first only when it is proven gone. Every adopted claim is
  audited (`task_claim_adopted`, naming the previous holder and the proof).
  The offer is recorded before any claim moves; if that write fails, the
  adoption fails with nothing moved.

- **Implicit start.** A CLI mutation with no bound session now starts and binds
  one when the terminal identity is unambiguous, instead of running
  unattributed (or being refused `E_SESSION_UNBOUND`). It starts nothing for an
  unqualified caller of a harness that live agents share (so
  `E_SESSION_AMBIGUOUS` still applies); a caller with `CLEO_AGENT_ID` gets its
  own agent session; and it never takes a worktree another live or
  unknown-liveness session owns. Implicit starts are serialized: one at a time
  per project in a process, and across processes every binding is a
  compare-and-set under one write transaction, so concurrent starts in one
  terminal scope yield exactly one session (the later caller joins it). A worktree binding of a session proven gone no
  longer captures a new harness. When a crashed session ran in the same harness
  and worktree, the new session continues it: it adopts the crashed session's
  claims and says so once (`W_SESSION_CONTINUED`: resumed orphan X, adopted
  claims A, B). Another harness or worktree starts fresh and adopts explicitly.
  `CLEO_IMPLICIT_SESSION=0` turns implicit start off. An explicit
  `cleo session start` in that terminal replaces the implicit session and
  keeps its claims only when no other live process runs it; an explicit
  session still blocks a second explicit start.

- **Dangling claims.** `cleo resume` releases claims of agents offline past the
  threshold only when their holder is proven gone (no active session, or every
  process it recorded is dead), never the caller's own, and only the lease it
  read: one renewed or replaced since stays (reported under
  `recovery.released`; holders of unknown liveness under `recovery.kept`).
- **Jobs.** `cleo resume` reports registered background jobs whose process is
  gone (`stoppedJobs`) with their restart hint; `nonDurable` flags a job whose
  command or restart hint lives in a session scratchpad or temp directory.

Not changed: core APIs that write focus (`startTask`, `stopTask`) still refuse
an unbound caller; the implicit start happens at the CLI dispatch layer.
