---
id: t16322-akb-engine-index-use
tasks: [T16322]
kind: chore
summary: "The AKB memory pilot runs on AKB 0.16.0, and its comparison counts the saved search index as AKB reports it"
---

Off by default, and no command reaches it. AKB checks the history of a file in pages now.
The file format and the schema are the same, but an export that AKB 0.14.0 made is refused
from now on (T16791), and its saved search index no longer fits: export again. When nothing
else matches, a search also finds words that begin with the asked one, from three letters
on. So that no memory is found by its generated key, the name of its kind or its status, keys
are now a digit and letters without the kind, entries have no title, and the status is a name
with the value true, such as `{ proposed: true }`. Exports from before are not current any
more. The comparison counts an index that was used, bypassed or rejected, and one whose file
is missing.
