---
id: t16418-unsent-work-survives-replica-change
tasks: [T16418]
kind: fix
summary: Changes not sent yet keep their dates, reasons and old values when a store gets a new replica
---

When a store was copied, restored or enrolled again, the changes it had not sent yet went out as one new change dated at that moment. An older edit could then replace a newer one from another device without a conflict, and a reopened task could be closed again. Each unsent change is now sent on its own, as it was written.

`cleo doctor sync-journal --repair` no longer dates a row it repairs as new: the row loses to any later edit or reopen, and the difference is shown as a conflict. A device that receives such a repair no longer sends the row's status back as its own new edit. `cleo doctor sync-journal` lists in `rebindAtRisk` the rows an older CLEO already packed that way and has not sent.

Changes that an older CLEO had not sealed when it gave the store a new replica have no saved date; they are dated no earlier than the changes sealed since.
