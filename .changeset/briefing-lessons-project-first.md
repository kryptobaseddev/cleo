---
id: briefing-lessons-project-first
tasks: [T15050]
kind: fix
summary: "briefing lessons list this project's records first, newest first, then global lessons, and a project observation from the last hour appears in the next briefing"
---

A cold-recovery briefing listed older global lessons from other projects and
hid the project's own wrap observation written minutes earlier.

- Each store keeps its own lessons pool, so newer global lessons never push
  this project's lessons out before ranking (`listLessons` `perStore`).
- A project observation of any type recorded in the last hour joins the
  lessons list among the project's records, in at most half the slots so
  curated lessons keep the rest.
- Among lessons that name the focused task, this project's come first.
- Session memory context lists scoped decisions newest first, so a decision
  resolved from superseded wording no longer leads newer direct hits.
