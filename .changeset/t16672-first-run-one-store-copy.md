---
id: t16672-first-run-one-store-copy
tasks: [T16672]
kind: fix
summary: The first command after an update copies a big store once, says so, and the other commands wait for it
---

Before a schema change CLEO copies the project store. On a store of 4 GB that takes a minute or
more. The other commands gave up waiting after 30 seconds, went on without the lease and each made
the same copy again. The copying command now records how long it may take, so the others wait for
it, and it says on stderr what it does when the store has 100 MB or more.
