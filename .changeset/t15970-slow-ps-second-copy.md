---
id: t15970-slow-ps-second-copy
tasks: [T15970]
kind: fix
summary: "On a loaded machine a second copy of a conversation can no longer write as the lead: CLEO waits longer once for ps, and refuses when it still cannot tell the copies apart. A holder or worker whose process is already recorded keeps writing when ps fails."
---

This holds for the installed `cleo` too: its launcher now passes its own parent process to the CLI, which uses it only when ps cannot read the launcher.

A caller that ps cannot read and whose parent process is not the recorded one is refused with "Nothing was written". While ps stays broken this also stops a holder that runs cleo through a shell. Where no ps can run at all, as in some sandboxes, the holder and its workers keep writing, but a second copy is not detected.
