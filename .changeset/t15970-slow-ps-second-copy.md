---
id: t15970-slow-ps-second-copy
tasks: [T15970]
kind: fix
summary: "On a loaded machine a second copy of a conversation can no longer write as the lead: CLEO waits longer once for ps, and refuses when it still cannot tell the copies apart. A holder or worker whose process is already recorded keeps writing when ps fails."
---

A caller that ps cannot read and whose parent process is not the recorded one is refused with "Nothing was written" and can run the command again. Where no ps can run at all, as in some sandboxes, nothing changes.
