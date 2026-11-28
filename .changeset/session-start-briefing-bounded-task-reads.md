---
id: session-start-briefing-bounded-task-reads
tasks: [T14453, T14679]
kind: fix
summary: "The session start briefing reads open tasks, ids and counts instead of loading every task row"
---

After its write commits, `cleo session start` builds a briefing. The briefing
loaded every non-archived task (`queryTasks({})`) with its dependencies and
relations, then derived each section from that list. On a store with 10,000
finished tasks, the briefing peaked at about 443 MB RSS, against 191 MB on an
empty store.

The briefing now loads full rows only for open tasks: everything except done,
cancelled and archived. Every section it reports is open work. What it needs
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

Gate 39's `session-start-large-store` probe now also seeds 10,000 finished
tasks with 8 KB descriptions, under the same 300 MB RSS ceiling.
