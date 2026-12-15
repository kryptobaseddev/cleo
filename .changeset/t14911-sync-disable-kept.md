---
id: t14911-sync-disable-kept
tasks: [T14911]
kind: fix
summary: "cleo login and cloud restore no longer turn sync back on for a store disabled with cleo sync disable"
---

`cleo sync disable` now records the operator's choice on the store, even one that never had sync. Login and `cleo cloud restore` leave such a store off whatever its cut state (never cut, cut pending, or cut), report status `kept-off`, and carry W_SYNC_DISABLED_KEPT into their own output; an explicit `cleo sync enable push` still turns it back on and clears the record. A restore now turns sync on only for the scope it restored, never the other store.
