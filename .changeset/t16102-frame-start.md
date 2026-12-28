---
id: t16102-frame-start
tasks: [T16102]
kind: fix
summary: A sync frame no longer claims or deletes undo of other writes when the queue is empty
---

A change-capture frame now starts after the last change the queue ever held, not after the rows still in it. Undo of writes made outside a frame is dropped once they are sealed and the next own change is sequenced, so it no longer counts against the undo budget for good.
