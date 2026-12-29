---
id: t16505-gone-numbers
tasks: [T16505, T16590, T15185]
kind: fix
summary: "The number of a deleted decision or sticky note is never given out again, and a store remembers how far its history was pruned."
---

Deleting the highest decision or sticky note freed its number, so another device could see one number mean two things.
