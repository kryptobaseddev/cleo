---
id: provider-harness-walk-one-ps
tasks: [T14744]
kind: perf
summary: "cleo calls under a provider session id run one ps instead of four to find their harness"
---

Under `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID` or `GEMINI_SESSION_ID`,
every `cleo` call walked its ancestors to record the harness process, with two
`ps` spawns per ancestor (about four per call, roughly 16 ms). Each ancestor
is now read once (entry and command line in one `ps`), and the harness the
provider id last ran under is remembered in the CLEO state dir, so a call
from that harness reads only its parent shell: one `ps`, roughly 6 ms. The
recorded keys are unchanged.
