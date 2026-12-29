---
id: t16559-send-again
tasks: [T16559]
kind: feat
summary: "Readable sync can sign a rejected text again and send a refused change again as a new transaction; nothing calls it yet"
---

A rejected text keeps its number, and a late answer to the old text still counts. A refused change that was corrected gets a new number and takes its undo along. An answer that arrives after the epoch of the stream changed is not stored. Today's sync is unchanged.
