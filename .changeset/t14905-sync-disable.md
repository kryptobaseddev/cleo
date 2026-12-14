---
id: t14905-sync-disable
tasks: [T14905]
kind: feat
summary: cleo sync disable turns the saved sync flags off persistently; cleo sync enable push turns them back on
---

`cleo sync disable [push|pull|seal|strict|all] [--scope]` flips the saved flags off for a store that is logged in with sync on. It is local only (no sign-in, no network) and leaves capture on so nothing recorded is lost. The CLEO_SYNC_<FLAG>=0 kill switches stop one process only. `cleo sync enable push` on a store that already has its genesis cut turns seal, push and pull back on and reports W_SYNC_REENABLED.
