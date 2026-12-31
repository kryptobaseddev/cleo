---
id: t16765-private-places
tasks: [T16765]
kind: fix
summary: The side-file hook keeps no copy in three more cases where the file is private. A worktree that lies away from its project, as new CLEO worktrees do, follows the ignore rules and the dot folders above that project. A rule for folders (notes/) counts for a link of that name. A folder whose name begins with a dot counts when the file is reached through it by a link, and when it lies above a CLEO worktree.
---
