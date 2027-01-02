---
id: t16919-new-doc-text-first
tasks: [T16919]
kind: fix
summary: The text of a new document reaches the other computer with the first sync, not behind hundreds of old ones
---

A sync moves at most 100 document texts. It took them in the order of their hashes, so a new document could wait for several syncs behind old texts. Half of these places now go to the newest documents first; the other half still walks through all others, so none is left out. A text is uploaded once, whichever computer holds it.

Until a text has arrived, `cleo docs fetch` and `cleo docs view` say that it is still on its way and advise `cleo cloud sync`. They advise `cleo docs doctor --repair` only for a text that was written here or had already arrived.
