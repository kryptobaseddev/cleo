---
id: studio-live-defects-gateway-port
tasks: [T15314]
kind: fix
summary: "fix 6 live CLEO Studio defects, unify default gateway port on 7777, and expose /keys in Studio primary nav"
---

Resolves all six live CLEO Studio defects tracked under T15314 and unifies the
default gateway port across CLI and Studio surfaces:

- Route `/api/nexus/*`, `/api/search`, `/code/flows`, and the mission-control
  dashboard to the active project `cleo.db` code-graph tables (`nexus_nodes`,
  `nexus_relations`) instead of the global registry store.
- Route `getConduitDb()` and `getDbStatus()` to the active project `cleo.db`
  (never retired `conduit.db`) and remove `signaldock` from the
  `/api/brain/substrate/[name]` 400 error text.
- Point `POST /api/project/doctor` at `cleo doctor --json` (validating that
  any explicit path or projectId belongs to a registered project and handling
  subprocess spawn errors cleanly) and `POST /api/project/gc` at strictly
  read-only `cleo gc --report` (removing the unsafe live-delete button so
  Studio never touches global `~/.claude/projects` transcripts).
- Extend `hooks.server.ts` same-origin CSRF guard to cover every mutating
  `/api/**` route (`/api/memory/*`, `/api/credentials*`, `/api/setup/*`,
  `/api/project/*`, `/api/tasks/*`) and enforce full-origin (scheme + host +
  port) matching in `csrf.ts`.
- Deterministically close per-tick SQLite handles in `/api/tasks/events` and
  `/api/brain/stream` SSE handlers.
- Export `DEFAULT_GATEWAY_PORT` (`7777`), `DEFAULT_GATEWAY_HOST`, and
  `DEFAULT_GATEWAY_URL` from `@cleocode/contracts/gateway/defaults.js` for
  Studio `_dispatch.ts`, `cleo web`, `cleo tui`, and `cleo daemon serve`, and
  add `/keys` to Studio primary navigation.
