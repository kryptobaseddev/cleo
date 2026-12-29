---
id: t15185-readable-sync-calls
tasks: [T16498, T15185]
kind: feat
summary: Typed calls for the readable sync path of Cleo Nexus, with every answer checked; nothing uses them yet
---

`@cleocode/contracts/readable-sync` describes what Cleo Nexus answers for the
handshake, push, pull, base, files and number blocks. `cloud/readable-sync.ts` in
core sends those calls, compares each answer with its question, and reads why
the server refused. Today's sync is unchanged.
