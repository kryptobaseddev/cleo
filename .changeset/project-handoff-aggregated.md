---
id: project-handoff-aggregated
tasks: [T14958]
kind: feat
summary: "cleo briefing and cleo resume carry one project handoff aggregated across sessions: the newest handoff of every workstream, so ending a small worker never replaces the main project map"
---

`lastSession` showed only the newest ended session's handoff, so a small
worker ending last hid the lead's map and every other workstream.

- `projectHandoff` keeps the newest handoff per workstream (the epic a scoped
  session worked under, else the task it last focused, else the session
  alone) across the newest 50 ended sessions with a handoff, read in one
  bounded page. Only a newer handoff on the same workstream replaces one.
- It merges every workstream's suggested next tasks and open blockers, and
  reports how many sessions it read and whether older ones fell outside.
- Agent names are recorded as provenance only: reading it needs no session
  id, agent name or scope.
