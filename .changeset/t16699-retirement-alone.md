---
id: t16699-retirement-alone
tasks: [T16699]
kind: fix
summary: A store that got a new id can send again
---

A store that is moved or put back gets a new id and tells Cleo Nexus that the old one has ended. Cleo Nexus refused the package with that notice, because it changes no row, and nothing after it was sent. It is counted as one change now. A package an older version left waiting is counted again and goes out by itself.
