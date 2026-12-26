---
id: main-red-uid-arm-and-startup-module
tasks: [T15126]
kind: fix
summary: "Rows written after a store open get their uid again, and the CLI entry loads one module fewer"
---

The store-open schema snapshot (T15076) puts back the handle's `exec` and
`prepare` when its scope ends. The open pass arms the lazy uid triggers
(T15073) inside that scope by wrapping the same two methods, and the
restore removed that wrapper. Every connection then stopped creating its uid
triggers: rows written after the open (drained twins, journal replay, sync
pushes) kept a NULL uid. The scope now restores a method only while it is
still its own wrapper.

The warm-daemon check in the CLI entry (T15090) imported
`cli/warm/protocol.js` statically, adding a module to every command's
startup graph and pushing `cleo show` over its gate 39 budget (401 of
400). The check now lives in `cli/lib/settle-then-exit.ts`, which the entry
already loads.
