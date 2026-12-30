---
id: t16759-ignore-rules
tasks: [T16759]
kind: fix
summary: The side-file hook keeps no copy in three more cases where git ignores the file. A rule for the contents of a folder only (folder/*) counts for a repository in it, a CLEO worktree of a project inside an ignored folder follows the rules above that project, and a file written through an ignored link is ignored wherever the link leads.
---
