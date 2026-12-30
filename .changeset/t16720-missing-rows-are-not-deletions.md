---
id: t16720-missing-rows-are-not-deletions
tasks: [T16720]
kind: fix
summary: Rows lost to damage are no longer deleted on your other computers by a sync repair
---

When a store had lost rows, `cleo doctor sync-journal --repair` recorded them as deleted, and the next sync deleted them on every other computer. An update that ran a migration could do the same by itself, and so could a store that got a new replica id.

A row that is gone without a recorded deletion is now never sent as deleted. The repair brings it back from this computer's own journal and from what it received, and sends nothing for it. What cannot be brought back is named, and its table stays marked.

If the rows were deleted on purpose, `cleo doctor sync-journal --repair --delete-missing <number>` sends their deletion. It takes the exact number of missing rows; with another number nothing is deleted.
