---
id: nexus-index-copies-and-age
tasks: [T15043]
kind: fix
summary: "NEXUS skips untracked project copies and dangling links, and reports an index older than nexus.freshness.maxAgeDays stale"
---

The code indexer no longer indexes untracked copies of a CLEO project kept
under the project root (a `cp -r` with no `.git`): a directory holding its own
`.cleo` with no git-tracked file under it (or any `.cleo` directory below a
root that is not a git work tree) is skipped and reported as "Untracked
project copy requires explicit inclusion". A new package that is not yet
git-added stays indexed. Nested repositories and linked worktrees stay skipped
as before.

A dangling symbolic link is now skipped ("Dangling symbolic link") instead of
failing the whole scan, so `cleo nexus analyze` and reindex-on-merge no longer
stop with `ENOENT` and leave the index stale.

An index older than `nexus.freshness.maxAgeDays` (default 7) is reported
`stale` in every answer's `data.freshness`, with `ageDays` and
`maxAgeDays`; the stale warning, `cleo nexus status` and
`cleo doctor --all-projects` name the age too. When no file
changed, the query's inline refresh only re-verifies the tree and restarts the
age; otherwise the usual cost budget decides.
