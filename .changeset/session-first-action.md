---
id: session-first-action
tasks: [T14963]
kind: fix
summary: "Use the first written step as the handoff hint when an agent repeats --next-action."
---

New handoffs from `cleo session end` and `cleo session stop` keep the
steps in order. A fresh session sees the first nonblank action as its
next step. Existing handoffs stay unchanged.
