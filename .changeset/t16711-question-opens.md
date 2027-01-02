---
id: t16711-question-opens
tasks: [T16711]
kind: fix
summary: "A question to the owner opens even when CLEO cannot save it, and helper sessions leave the conversation with its lead"
---

When CLEO could not save an owner question, its hook blocked the question and hid the reason.
The question now opens and the hook prints the real error.

The session of a merge sweep no longer binds the conversation it runs in. A helper session that
CLEO starts in its own worktree no longer takes the conversation from a lead whose earlier
process has ended.
