---
id: t16544-docs-list-once
tasks: [T16544]
kind: fix
summary: "cleo docs list shows each document once, project-wide and under --task: its copy in the blob store and the rows of its earlier versions are no longer listed beside it. cleo docs remove takes both from the owner along with the document, unless another document of that owner has the same bytes. It deletes no stored bytes: blobPurged is now always false, and the new bytes field says whether they are kept, whether docs fetch still finds them by hash, and why. Documents that exist only in the blob store stay listed and fetchable, now also project-wide when their owner has no other document; that includes copies left by a docs remove of an earlier release, because nothing tells them apart."
---
