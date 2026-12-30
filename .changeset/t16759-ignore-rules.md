---
id: t16759-ignore-rules
tasks: [T16759]
kind: fix
summary: The side-file hook keeps no copy in three more cases where git ignores the file. A rule for the contents of a folder only (folder/*) counts for a repository in it, a CLEO worktree in the project's own .cleo/worktrees follows the rules above that project when it lies inside an ignored folder, and a file written through an ignored link is ignored wherever the link leads.
---
