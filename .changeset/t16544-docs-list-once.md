---
id: t16544-docs-list-once
tasks: [T16544]
kind: fix
summary: "cleo docs list shows each document once, project-wide and under --task: its copy in the blob store and the rows of its earlier versions are no longer listed beside it. cleo docs add of a file whose bytes already are a document stores the new owner's copy under the document's own name and answers with the file name as alias, so it is not listed twice; copies added so by an earlier release still are. A blob store entry with a name of its own is listed, also when its bytes are the same. cleo docs remove takes the document's copies and version rows from the owner along with it; while the document has another owner, a version row only this owner had goes to that owner. It deletes no stored bytes: blobPurged is now always false, and the new bytes field says whether they are kept, whether docs fetch still finds them by hash, and why. Documents that exist only in the blob store stay listed and fetchable, now also project-wide when their owner has no other document; that includes copies left by a docs remove of an earlier release, because nothing tells them apart."
---
