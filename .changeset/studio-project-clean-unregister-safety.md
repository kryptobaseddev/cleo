---
id: studio-project-clean-unregister-safety
tasks: [T15340]
kind: fix
summary: "harden Studio /api/project/clean and /api/project/[id] against unconfirmed purges, moved projects, and cross-project unregisters"
---

Hardens the two global project registry mutation routes in CLEO Studio
(`POST /api/project/clean` and `DELETE /api/project/[id]`) to eliminate
accidental cross-project deletion and preserve moved projects:

- **`POST /api/project/clean`**: stays dry-run only by default and returns
  exact candidate rows plus refused rows; live purges (`dryRun: false`) require
  an explicit `confirm.rows` list matching the current preview candidates 1:1
  on `projectId` and resolved `projectPath`, refuse any project whose path may
  have moved (relocated, absent on disk, unreadable, id-mismatched, other-host,
  or non-live/divergent location history), and scope deletes strictly to the
  exact confirmed project IDs.
- **`DELETE /api/project/[id]`**: acts only on the currently selected Studio
  project (`locals.projectCtx.projectId`), requires explicit confirmation
  naming it (`{ confirm: "<projectName>" }`), and atomically captures a full
  before-image snapshot across all five global registry tables into a durable,
  reversible receipt (`unregisterProjectWithReceipt` /
  `restoreUnregisteredProject`).
- Keeps the full-origin CSRF guard in `hooks.server.ts` on both routes and adds
  an end-to-end temp global registry safety suite verifying AC1, AC2, and AC3.
