---
id: t15338-unify-global-config-path
tasks: [T15338, T15309]
kind: fix
summary: "Unify the global config.json path on @cleocode/paths getGlobalConfigPath() with lossless merging migration."
---

- Add `getGlobalConfigPath()` to `@cleocode/paths` (`<platformPaths.config>/config.json`, honouring `CLEO_CONFIG_HOME`) and route every global config reader and writer through it (`config.ts`, `config/registry.ts`, `scaffold/global-scaffold.ts`, `status/index.ts`, `logger.ts`, `sentient/daemon.ts`, `sentient/daemon-api.ts`, `runtime/sentient-subsystem.ts`, `first-run-detection.ts`, `curator.ts`, `install-daemon-service.mjs`, and LLM config).
- Harden `migrateGlobalConfigToConfigDir()` with a canonical same-path/same-inode guard (never renames or removes a live file when `CLEO_HOME` and `CLEO_CONFIG_HOME` resolve to the same path), lossless deep-merge when the canonical target already exists (existing target keys win, source-only keys are added, nothing is dropped), a `config-dir-v2.done` marker so installs that previously stamped `config-dir-v1.done` still merge without key loss, and mode `0o600` preservation on target and backup.
- Protect the real platform CLEO config directory in `vitest.setup.ts` (`E_TEST_REAL_DATA_WRITE`) and isolate `CLEO_CONFIG_HOME` across test suites that override `CLEO_HOME`.
