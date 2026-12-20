---
id: t15309-global-backup-preservation-and-config-unification
tasks: [T15309]
kind: fix
summary: "Stop ensureGlobalHome from deleting backups, VERSION, and schemas, archive legacy entries with receipts, and unify the global config.json path."
---

- Remove live global write targets (`backups`, `VERSION`, `schemas`) from `STALE_GLOBAL_ENTRIES` in `packages/core/src/scaffold/global-scaffold.ts`.
- Replace recursive deletion in `ensureGlobalHome()` with atomic archival into `<cleoHome>/.archive/legacy-<iso>/` plus a JSON `receipt.json`.
- Unify every global `config.json` reader and writer (`cleo config --global`, `cleo setup`, first-run detection, LLM credentials, logger, sentient daemon, curator, and `ensureGlobalHome`) on `@cleocode/paths`'s `getGlobalConfigPath()` (`<platformPaths.config>/config.json`) with one-time forward migration from legacy `<cleoHome>/config.json`.
