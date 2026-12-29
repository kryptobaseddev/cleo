---
id: t16577-save-state-core
tasks: [T16577]
kind: feat
summary: Core function that keeps the whole present state of any agent in one step, without a session, and gives it back by agent or id
---

A save is an append-only record. The next one of the same agent takes its place and the history stays; the same text again writes nothing. Parts for other projects go into their own stores. The records sync to the owner's own devices, as sessions do. The command and its place in `cleo resume` follow.
