---
id: t16368-doctor-scratch-lines
tasks: [T16368]
kind: feat
summary: '`cleo doctor` shows agent scratch folders in up to four lines: what deleting all of them frees now, then the three that free most, each with its state. The `du` size is named as no free space, and the line says when the read is partial. `cleo gc --report` no longer takes its own helper process for a user of a folder, and names commits that only a tag or another ref of a scratch checkout holds.'
---
