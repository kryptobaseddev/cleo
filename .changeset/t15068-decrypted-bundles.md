---
id: t15068-decrypted-bundles
tasks: [T16795, T15068]
kind: fix
summary: "An encrypted backup bundle is no longer written decrypted into the system temp folder"
---

`cleo backup import` and `cleo backup inspect` wrote the decrypted bundle into the temp folder of the
system before they read it. A crash left it there, and on a shared temp folder other users could read
it. Both now keep it in memory.
