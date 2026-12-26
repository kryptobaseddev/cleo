---
id: t14966-cut-merge-added-changesets
tasks: [T14966]
kind: fix
summary: "cleo release cut no longer fails with E_INTERNAL (gh commits//pulls, HTTP 422) on a changeset added inside a merge commit"
---

The merged-PR check now looks up the first-parent commit on the default branch that added each changeset, which is the pull request's merge or squash commit, so a changeset added inside a merge commit is found and checked against the PR that merged it. A changeset with no such commit is refused as `E_RELEASE_UNMERGED_CHANGESET` naming its path; an empty sha never reaches gh. The flake-fix proof skips a malformed sha the same way.
