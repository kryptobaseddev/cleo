---
id: owner-authority-roots-default-branch-pin
tasks: [T15381]
kind: fix
summary: "pin owner authority checks to tracked .cleo/owner-settings.json on the default branch and fail doctor/briefing on unconfirmed owner key changes"
---

Hardens owner-authority roots (`@cleocode/core` and `ct-release-orchestrator` skill) against local anchor deletion and same-OS-user re-keying:

- **Default-branch pubkey pin**: `readDefaultBranchOwnerSettings`, `judgeOwnerState`, and `verifyOwnerAuthorityKey` pin owner authority to tracked `.cleo/owner-settings.json` on the repository's default branch (`origin/HEAD` / `origin/main` / `origin/master`, else local `main` / `master`), refusing any differing key across overrides, owner approvals, standing release authorizations, sealed owner settings, `goals.owner.*`, and delegation.
- **Unconfirmed password-free resets refused everywhere**: `judgeOwnerState` now distinguishes `unconfirmed` (`resetFrom` set) from `ok`, so password-free resets never produce an accepted key in any owner-authority check until tracked `.cleo/owner-settings.json` on the default branch matches and `cleo config owner-enroll --confirm` succeeds.
- **Doctor and briefing FAIL on owner key change**: `cleo briefing` now surfaces tampered or unconfirmed owner enrollments via `ownerAuthority` (`status: 'fail'`) and a `FAIL [owner_enrollment]` warning alongside `cleo doctor`.
- **Honest authority documentation**: updates `CLEO-REFERENCE.md`, `docs/spec/gate-integrity.md`, `docs/adr/adr-051-override-patterns.md`, `ct-release-orchestrator`, and security module docs to state that the owner-auth password is the only owner secret and that TTY and `CLEO_AGENT_ROLE` are guardrails, not authority.
