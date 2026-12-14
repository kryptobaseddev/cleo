---
id: session-start-briefing-bounded-task-reads
tasks: [T14453, T14679, T14682]
kind: fix
summary: "The session start briefing and the session end handoff read capped open-task summary rows, ids and counts instead of every task row"
---

After its write commits, `cleo session start` builds a briefing. The briefing
loaded every non-archived task (`queryTasks({})`) with its dependencies and
relations, then derived each section from that list. On a store with 10,000
finished tasks, the briefing peaked at about 443 MB RSS, against 191 MB on an
empty store.

The briefing now reads open tasks through the shared `loadOpenScopeTasks`
helper, the same read the session end handoff uses: everything except done,
cancelled and archived. That helper (T14682) now filters in SQL: a rooted
scope reads the open subtree through `queryTasks({ descendantOf })` and never
loads finished rows. It returns summary rows (no description, notes,
acceptance, files or verification) and stops at `OPEN_SCOPE_TASK_CAP` (2,000)
rows in `queryTasks`' default order. An open task under an archived parent
stays out of a rooted scope, as it was under `queryTasks({})`.

A cut is never silent. `loadOpenScopeTasks` returns `{ tasks, total, truncated }`,
and the briefing then carries a `taskCap` field and a `W_TASKS_CAPPED` warning
(in its `warnings` and the envelope's `meta.warnings`) naming the total and
the cap. A scoped briefing reads its scope rooted, so the cap applies within
the scope, as the session end handoff does. The focused task is always read by
id, so a focus past the cap is still the current task. The default task order
breaks position and createdAt ties by id, so the cap's cut is deterministic. Every section it reports is open work. What it needs
from finished tasks is read in targeted ways:

- dependency status: by id, as before
- scope membership: the epic's subtree, through `queryTasks({ descendantOf })`
- live handoff suggestions: by id, through `queryTasks({ ids })`
- epic completion: one recursive count query, `DataAccessor.countSubtreeCompletion`
- related docs: only the tasks that own an attachment, from
  `AttachmentStore.listOwnerIds`

Within its limits the briefing shows the same tasks, epics, completion
percentages and docs as before.

Knowledge coverage keeps its 2 s budget. With a published assessment it now
reads one indexed-file row to learn whether the graph is empty, instead of
every indexed file.

Gate 39's `session-start-large-store` and `session-end-large-store` probes
now also seed 8,000 done and 5,000 pending tasks with 8 KB descriptions,
under their 300 MB RSS ceilings.
