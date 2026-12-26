---
id: native-readonly-cleo-show
tasks: [T15412]
kind: feat
summary: "Serve read-only cleo show natively via crates/cleo-store and the cleo-native front door with automatic Node fallback"
---

Implements ADR-101 Stage 1 slice 1:

- Adds `crates/cleo-store`, a strictly read-only (`SQLITE_OPEN_READ_ONLY`, `PRAGMA query_only = ON`) Rust SQLite kernel using bundled `rusqlite` and schema-qualified reads of project and global `cleo.db`, embedding Drizzle migration SHA-256 hashes at compile time so any schema mismatch falls back to Node.
- Evolves `crates/cleo-warm-client` into the `cleo-native` front door serving `cleo show <id>`, `--full`, and `--field <ptr>` natively with zero daemon and zero Node boot, while handing every unsupported verb/flag, schema mismatch, `CLEO_NATIVE=0`, or native error to `node bin/cleo.js` unchanged.
- Routes `show` through `bin/cleo-warm` in `install-launcher.js` / `launcher.sh` (keeping `bin/cleo.js`'s `#!/usr/bin/env node` shebang and probe-before-enable check), adds `musl-tools` to `cleo-warm-prebuild.yml` for static Linux musl builds with bundled SQLite, enforces the 15 MiB unpacked cap across all 5 targets, and adds `native:show` + peak RSS measurement to the T15341 scorecard.
