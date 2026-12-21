---
id: owner-authority-roots-default-branch-pin
tasks: [T15381]
kind: fix
summary: "pin owner authority checks to tracked .cleo/owner-settings.json on the default branch and fail doctor/briefing on unconfirmed owner key changes"
---

Hardens owner-authority roots (`@cleocode/core` and `ct-release-orchestrator` skill) against local anchor deletion and same-OS-user re-keying:

- **Default-branch pubkey pin and replace/ref hardening**: `readDefaultBranchOwnerSettings`, `judgeOwnerState`, and `verifyOwnerAuthorityKey` resolve the default branch only from `refs/remotes/origin/HEAD` (guarded under `refs/remotes/origin/`) or the configured default — never the current worktree — with `--no-replace-objects` / `GIT_NO_REPLACE_OBJECTS=1`, fail closed in detached and linked (non-main) worktrees, treat default-branch deletion after prior history as tampering, and accept default-branch key rotations automatically only when signed by the previous enrolled key (`rotation.previousKeySig`).
- **Unconfirmed first enrollments and password-free resets refused everywhere**: `judgeOwnerState` distinguishes `unconfirmed` (first enrollment not yet committed to the default branch, unproven `resetFrom`, or unsigned default-branch rotation) from `ok`; every owner-authority check refuses `unconfirmed` and `setOwnerOverrideCap` judges owner state before returning `E_OWNER_NOT_ENROLLED`.
- **Doctor and briefing FAIL on owner key change**: `cleo briefing` surfaces uncommitted first enrollments, tampered/deleted anchors, and unconfirmed resets via `ownerAuthority` (`status: 'fail'`) and a `FAIL [owner_enrollment]` warning (and surfaces check errors as warnings rather than swallowing them) alongside `cleo doctor`.
- **Honest authority documentation**: updates `CLEO-REFERENCE.md`, `docs/spec/gate-integrity.md`, `docs/adr/adr-051-override-patterns.md`, `ct-release-orchestrator`, and security module docs to state that the owner-auth password is the only owner secret, TTY and `CLEO_AGENT_ROLE` are guardrails not authority, and same-OS-user merges or `git update-ref` writes are not prevented.
