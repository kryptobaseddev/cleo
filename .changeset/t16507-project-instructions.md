---
id: t16507-project-instructions
tasks: [T16507]
kind: feat
summary: '`cleo doctor` now checks the instruction files of every registered project: links, embedded copies, old copies, and CLEO text written by hand, with file and line. `cleo doctor global-delivery --projects --repair` gives every harness its global block and turns the copies in the projects into links, with `--dry-run`, a backup of each file and `--undo`. Text of yours is never deleted: it moves below the block, or the file is left alone and named. `cleo upgrade` writes links instead of copies once every harness has the CLEO text in its global file. One yes in `cleo setup` writes every harness found on the computer, Kimi too, and Kimi gets the CLEO skills in the folder it reads.'
---
