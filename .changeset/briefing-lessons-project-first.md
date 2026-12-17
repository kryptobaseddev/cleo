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
- Lesson dates compare as ISO UTC, so a local SQLite date and a synced ISO
  date order correctly.
- A project observation of any type recorded in the last hour joins the
  lessons list among the project's records.
