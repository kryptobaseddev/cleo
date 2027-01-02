---
id: t16725-section-state-after-sync
tasks: [T16725]
kind: fix
summary: An edit of a document after a sync or a restore no longer puts an older section text back
---

`cleo docs update` keeps a working copy of each section on this computer. After a sync or a restore had brought a newer version of the document, that copy was still the old one and was trusted: an edit of another section put the old text back over the synced one, with no conflict, and an edit of the synced section was refused as a conflict. A working copy now counts only for the version it was made for; otherwise the current text is used.

`cleo docs doctor` has a new check, `reverted-section`: it names every section whose current text an earlier version had already replaced. Nothing was deleted, so both texts are in the version history. A text that was restored on purpose is listed too.
