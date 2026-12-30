---
id: t16655-takeover-moves-claims
tasks: [T16655]
kind: fix
summary: cleo goal resume moves the task claims of a holder that is gone, and shows the limits of the new harness first
---

- After `cleo goal resume` the goal had a new holder while its tasks stayed claimed by the old session. Claims of a session that is proven gone now move with the goal, with the audit of `cleo claim <id> --take-over`. A holder that lives, or is not proven gone, keeps its claim, and the answer names it with the next command.
- What the goal runtime says will not work in the new harness stands in `limits`, right after `driver`.
