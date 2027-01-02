---
id: t16716-no-silent-merge-loss
tasks: [T16716, T16717]
kind: fix
summary: Sync records a conflict for every edit a delete or a second copy of the same row replaces
---

An edit made on one device was dropped without a word when another device deleted the row later. It is now listed in `cleo cloud conflicts` with its text, whichever device syncs first; the row stays deleted.

Two devices that create the same document, release or publication with different content now get a conflict too. Before, the newer row replaced the other one silently. The times at which each device created the row are not a conflict.
