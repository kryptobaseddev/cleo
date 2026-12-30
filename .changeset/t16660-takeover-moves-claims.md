---
id: t16660-takeover-moves-claims
tasks: [T16660]
kind: fix
summary: cleo goal resume moves the task claims of the old goal holder when it is gone, and shows the limits of the new harness first
---

- After `cleo goal resume` the goal had a new holder while its tasks stayed claimed by the old session. The claims of the old goal holder now move with the goal when its session is proven gone, with the audit of `cleo claim <id> --take-over`. Every other claim stays, that of a gone worker too, and the answer names its holder with the next command.
- What the goal runtime says will not work in the new harness stands in `limits`, right after `driver`.
