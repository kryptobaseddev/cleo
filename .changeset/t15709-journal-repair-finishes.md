---
id: t15709-journal-repair-finishes
tasks: [T15709]
kind: fix
summary: cleo doctor sync-journal --repair finishes, and a removed row no longer comes back through an old upload
---

`cleo doctor sync-journal --repair` repaired the rows of a suspect table but
left the table marked when a counter had drifted from the real number of rows, so
the store could never make its first snapshot. The repair now sets that counter
from the rows it has just compared, reports the old and the new value, and clears
the mark. A row that was added, not yet sent and then removed before the store got
a new replica id now goes out as removed. Before, its bookkeeping stayed behind,
and a device restored from that store could not join.
