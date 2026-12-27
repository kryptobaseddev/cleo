---
id: t15970-slow-ps-second-copy
tasks: [T15970]
kind: fix
summary: "On a loaded machine a second copy of a conversation can no longer write as the lead: CLEO waits longer once for ps, and refuses when it still cannot tell the copies apart."
---

If the only holder's own process stays unreadable for about six seconds, its command is refused with "Nothing was written" and can be run again.
