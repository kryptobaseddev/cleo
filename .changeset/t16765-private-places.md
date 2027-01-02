---
id: t16765-private-places
tasks: [T16765]
kind: fix
summary: The side-file hook keeps no copy in more cases where the file is private. A file in a worktree that lies away from its project, as new CLEO worktrees do, is also judged by its place in that project (ignore rules above it, dot folders, notes vaults, personal and excluded folders). A rule for folders (notes/) counts for a link of that name. A folder whose name begins with a dot counts when a link in or below it leads to the file, and when it lies above a CLEO worktree.
---
