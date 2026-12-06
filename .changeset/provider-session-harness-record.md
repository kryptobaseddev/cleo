---
id: provider-session-harness-record
tasks: [T14741]
kind: fix
summary: "cleo session end --stale now ends an abandoned Claude Code, Codex or Gemini session once its harness process is gone"
---

A session started under a provider session id (`CLAUDE_CODE_SESSION_ID`,
`CODEX_THREAD_ID`, `GEMINI_SESSION_ID`) was bound only by that id, which
records no process, so `cleo session end --stale` kept it as liveness-unknown
forever and never ended most abandoned agent sessions. Binding such a session
now also records the harness process it runs under
(`harness:<program>:<pid>@<start>`, scoped to the provider or agent key), and
`end --stale` ends the session once that process is gone, keeping it while the
harness runs. The Terminal tab, iTerm tab or tmux pane key the same bind
wrote is judged by that harness too, and a harness resumed under the same id
(`claude --resume`) records its own process on its next call, so a resumed
session is kept. The record is not an identity: resolution and adoption of a
human's tab session are unchanged.
