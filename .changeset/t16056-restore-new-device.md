---
id: t16056-restore-new-device
tasks: [T16056]
kind: fix
summary: Cloud restore works on a device that does not have the project yet
---

A restore keeps the snapshot's twin-collapse keys, so the frozen docs guards of a store written by a released build are recognized. Snapshots uploaded before this fix restore without a new push.
