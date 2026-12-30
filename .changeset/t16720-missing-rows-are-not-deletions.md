---
id: t16720-missing-rows-are-not-deletions
tasks: [T16720]
kind: fix
summary: Rows lost to damage are no longer deleted on your other computers by a sync repair
---

When a store had lost rows, `cleo doctor sync-journal --repair` recorded them as deleted, and the next sync deleted them on every other computer. An update that ran a migration could do the same by itself, and so could a store that got a new replica id.

A row that is gone without a recorded deletion is now never sent as deleted. The repair brings it back from this computer's own journal and from what it received, and `cleo cloud sync` fetches the others from the stream. Nothing is sent for them. What cannot be brought back is named with the reason, its table stays marked, and this computer writes no snapshot without it. A row of a table with secrets comes back only together with its secret; a project store cannot fetch those yet, so such a row stays missing there.

`cleo doctor sync-journal --repair --delete-missing <number>` records a deletion only for missing rows that were never sent, so that nothing else holds them. It takes their exact number. Rows that the stream or another computer holds, and rows with a secret, are refused, because deleting them would destroy the good copy.
