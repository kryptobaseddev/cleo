---
id: t15309-global-backup-preservation-and-config-unification
tasks: [T15309]
kind: fix
summary: "Stop ensureGlobalHome from deleting backups, VERSION, and schemas, and archive legacy global entries with a receipt."
---

- Remove live global write targets (`backups`, `VERSION`, `schemas`) from `STALE_GLOBAL_ENTRIES` in `packages/core/src/scaffold/global-scaffold.ts`.
- Replace recursive deletion in `ensureGlobalHome()` with collision-proof atomic archival into `<cleoHome>/.archive/legacy-<iso>-<random>/` plus an exclusively-written `receipt.json`.
- Add regression tests proving zero live writers for remaining stale entries (with non-vacuous positive controls), same-millisecond archive collision safety, and byte-for-byte survival of `backups/sqlite` snapshots across repeated `bootstrapGlobalCleo()` runs.
