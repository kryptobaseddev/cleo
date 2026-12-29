---
id: t16546-send-readable-outbox
tasks: [T16546]
kind: feat
summary: "Readable sync can send the signed outbox of a stream and keep what the server decided; nothing calls it yet"
---

`cloud/readable-push.ts` sends the texts without an outcome in the order of their numbers, in calls of the size the server takes. It can stop at any point and go on. Today's sync is unchanged.
