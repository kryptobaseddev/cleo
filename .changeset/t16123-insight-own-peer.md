---
id: t16123-insight-own-peer
tasks: [T16123]
kind: fix
summary: "a conversation insight is stored under the peer it is about, and an empty peer is refused"
---

An insight saved by the dialectic evaluator carried no peer, so it was stored as
shared with everyone. It is now stored under the active peer of the host, never
under one that a model wrote. Without an active peer it is skipped with a warning.
Nothing calls the evaluator today, and the duplicate check still ignores peers
(T16136), which has to change before anything does.
