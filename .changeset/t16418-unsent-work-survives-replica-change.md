---
id: t16418-unsent-work-survives-replica-change
tasks: [T16418, T16721]
kind: fix
summary: Changes not sent yet keep their dates, reasons and old values when a store gets a new replica
---

When a store was copied, restored or enrolled again, the changes it had not sent yet went out as one new change dated at that moment. An older edit could then replace a newer one from another device without a conflict, and a reopened task could be closed again. Each unsent change is now sent on its own, as it was written.

`cleo doctor sync-journal --repair` no longer dates a row it repairs as new: the row loses to any later edit or reopen, and the difference is shown as a conflict. A repaired delete still removes the row, and shows as a conflict any later edit it removes. A repaired row the journal never knew is dated by its own modification time, so a newer version from another device stays. A device that receives such a repair no longer sends the row's status back as its own new edit. `cleo doctor sync-journal` lists in `rebindAtRisk` the rows an older CLEO already packed that way and has not sent.

Changes that an older CLEO had not sealed when it gave the store a new replica have no saved date; they are dated no earlier than the changes sealed since.

A store whose undo log is full (256 MiB) no longer takes a new replica at the next pull. That freed nothing while a push was held, and it sent older edits as new ones. Its unsent changes now go out unchanged under the same replica once the push works. `cleo cloud status`, `cleo cloud sync` and `cleo doctor sync-journal` say how many changes wait, why, and which command helps; the warning ends once the undo has drained. What an older CLEO already sent after such a change keeps its dates; `cleo doctor sync-journal` names those replicas in `undoBudgetRebinds`.

A store that takes over the stream's state no longer leaves out rows that do not fit yet, such as a task whose number another unsent task holds here, or a row whose parent comes later. They used to stay away for good without a word. Now they are tried again until they fit; what still waits is named by `cleo cloud sync` and `cleo cloud status`, and every sync tries it again. While a row waits, this store writes no snapshot.
