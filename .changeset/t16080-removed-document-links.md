---
id: t16080-removed-document-links
tasks: [T16080]
kind: fix
summary: "docs remove now takes the owner's links to the document out of the graph, and updates of binary documents record the version they replaced"
---

`cleo docs remove` left the document's `documents` and `embeds` edges to the removed
owner in the graph. They now go with the owner's link; other owners' links and
`supersedes` edges stay. When no attachment holds the content any more, its node goes
too, unless another edge still names it. The removal is saved first: when the graph
step fails, the reply carries a `W_DOC_GRAPH_PROJECTION_FAILED` warning, and running
the same command again finishes it, answering `E_NOT_FOUND` with a note that the links
are cleared. A name that is not found never clears links of other content.

An update whose bytes are not text now records a version and moves the document's
head, as a text update does, so the replaced version is known and marked.
A text update whose `--base-version-uid` is behind the head is refused with
`E_DOC_BASE_UNSUPPORTED` when either version is not text.
