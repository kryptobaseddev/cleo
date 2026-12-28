---
id: t16080-version-projection
tasks: [T16080]
kind: fix
summary: "docs update and docs supersede now put the new version in the graph at once, linked to its owners and to the version it replaced"
---

Only `cleo docs add` wrote a document's graph node and its `documents` edge, so a
version written by `cleo docs update`, or a successor named by
`cleo docs supersede`, could stay out of the graph until a backfill. Both now write
them, plus a `supersedes` edge to the replaced version, which keeps its own node
and links. Content that is still the current version of another doc is not marked
as replaced.

The document is saved first. When the graph write fails, the reply carries a
`W_DOC_GRAPH_PROJECTION_FAILED` warning, and running the same command again
finishes it. When the store does not record which version was replaced (updates
of binary files, and updates made before version history), it is not marked, and
a `W_DOC_REPLACED_VERSION_UNKNOWN` warning says so.
