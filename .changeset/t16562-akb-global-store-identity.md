---
id: t16562-akb-global-store-identity
tasks: [T16562]
kind: feat
summary: "The checked reader of the AKB memory pilot answers for the global store too, in the CLEO home and on the machine that the export came from"
---

The pilot stays off by default, and no command reaches it. An export of the global store now
names it by a hash of the `device-id` of its CLEO home, the machine, and the places of both on
the disk. A stale file, one of another home or machine, and one that names no store are each
refused and counted for a reason of their own. A home that was copied or moved to another disk
or machine needs a new export. The `device-id` stays out of the export and of every sync.
