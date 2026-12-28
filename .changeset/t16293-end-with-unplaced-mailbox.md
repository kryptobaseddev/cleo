---
id: t16293-end-with-unplaced-mailbox
tasks: [T16293]
kind: fix
summary: A subagent can end its own session again when its harness holds a mailbox that is not shown to be its own
---

`cleo session end` refused with "cannot tell whether <name> is this session's mailbox" when the harness held a mailbox no record tied to the session. A subagent always met this when its parent was started with an agent name, because both share one harness session.

The session now ends. That mailbox is left alone, and `warnings` names it and its holder. `mailbox.state` is `unchecked`, never `not-held`. A failed or unproven release of the session's own mailbox still keeps the session open.

A session without an agent name no longer claims a mailbox when it has a parent or shares its harness session. A mailbox that carries the session's own agent name is released even when a subagent owns the harness key.
