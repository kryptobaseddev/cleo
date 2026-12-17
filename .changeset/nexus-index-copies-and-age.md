---
id: nexus-index-copies-and-age
tasks: [T15043]
kind: fix
summary: "NEXUS skips untracked project copies and dangling links, and reports an index older than nexus.freshness.maxAgeDays stale"
---

The code indexer no longer indexes untracked copies of a project kept under
the project root (an exported tree or a `cp -r` with no `.git`): a directory
holding `.cleo`, or a `.gitignore` beside `package.json`, `Cargo.toml`,
`pyproject.toml` or `go.mod`, with no git-tracked file under it, is skipped
and reported as "Untracked project copy requires explicit inclusion". Nested
repositories and linked worktrees stay skipped as before.

A dangling symbolic link is now skipped ("Dangling symbolic link") instead of
failing the whole scan, so `cleo nexus analyze` and reindex-on-merge no longer
stop with `ENOENT` and leave the index stale.

An index older than `nexus.freshness.maxAgeDays` (default 7) is reported
`stale` in every answer's `data.freshness`, with `ageDays` and
`maxAgeDays`; `cleo doctor --all-projects` names the age too. When no file
changed, the query's inline refresh only re-verifies the tree and restarts the
age; otherwise the usual cost budget decides.
