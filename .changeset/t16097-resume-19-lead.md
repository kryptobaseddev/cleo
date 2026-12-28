---
id: t16097-resume-19-lead
tasks: [T16097]
kind: fix
summary: 'A lead whose session began under 2026.12.19 can be resumed after a crash. Its process is now recorded with its agent name on its first command by session id, so the crash can be proven. If it crashed before any such command, cleo session resume by the same agent name works after 5 quiet minutes, with a warning; an earlier copy that still runs is refused on its next write. Before that, the refusal names the remaining wait. Set CLEO_AGENT_ID to the same name before resuming: a start with only --agent is not enough to come back from a new conversation, and the refusal does not say so yet. A background job registered without a start time says that its pid is alive but unconfirmed.'
---
