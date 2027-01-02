---
id: t16784-deletes-nobody-made
tasks: [T16784]
kind: fix
summary: Deletes an older CLEO recorded for rows that were only missing are no longer sent
---

Before v2026.12.34 a sync repair, an update that ran a migration, or a new replica id recorded a delete for a row that was only missing on this computer. If such a delete was still waiting to be sent, the next push would have deleted the row on every other computer.

The push now takes these deletes out first and names them per table. The rows count as missing here, and the repair or the next sync brings them back. A delete after a new replica id is sent when the journal shows that somebody made it; where nothing shows it, it is held too, because a delete can be made again and a lost row cannot. Ordinary deletes and the pruning of logs are not touched.

If such deletes are already in a signed package, the push stops before it and says how to go on; changes of other computers still arrive. `cleo doctor sync-journal` lists them all without changing anything.
