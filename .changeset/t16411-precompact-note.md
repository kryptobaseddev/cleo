---
id: t16411-precompact-note
tasks: [T16411]
kind: fix
summary: the pre-compact hook leaves a note on the open session, and safestop --commit is refused
---

- The pre-compact hook never ran, because it waited for a `.current-session` file that nothing writes. It now asks `cleo`, which finds the session from the conversation id the harness exports and refuses a session of another caller. Without a session, outside a project or for a subagent it prints nothing. It always exits 0.
- The hook no longer ends the session. The agent goes on in the same conversation after a compaction, so it stores a note with `cleo safestop --no-session-end --handoff`. When that fails, the hook says that nothing was noted. It writes no `handoff-emergency-*.json` files any more.
- `cleo briefing` shows the three newest notes left on your own open session as `sessionNotes`.
- `cleo safestop --commit` is refused by name. It was accepted and did nothing. The shell version ran `git add -A` and `git commit --no-verify` on the whole working tree. Commit your files with git instead.

Installed copies of the hook change at the next install (`cleo init`). OpenCode starts the hook without a conversation id, so there it works only when the session can be found another way.
