---
id: t16107-candidate-migration-guard
tasks: [T16107]
kind: fix
summary: A build that is not a published release no longer changes the schema of a real store unless that store is named
---

Only the release workflow stamps a build as a release. Any other build (a packed release candidate, a build from a main checkout) refuses to migrate a store outside a temp folder, and the refusal names the build, the store and the way to allow it. `CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS=1` now covers stores in temp folders only; for any other store, set it to the path of the store. `cleo doctor migrations` lists which program (version, commit, path, pid) ran the newest migrations.
