---
id: t16578-side-file-hook
tasks: [T16578]
kind: feat
summary: A hook for Claude Code that stores state, handoff, plan and to-do files in CLEO before an agent writes them, and refuses the clear ones. The stored text travels like a task note, in the encrypted sync. sideFiles.mode in the project or global config sets enforce, observe (stores without refusing) or off; CLEO_SIDE_FILES overrides it. Turning it off is recorded with who and when.
---
