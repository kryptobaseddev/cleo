---
id: review-verdict-carry-forward
tasks: [T14880]
kind: fix
summary: Review verdicts carry forward across a clean merge of main instead of all going stale
---

Merging main into a PR made every review verdict stale even when the PR's own changes were untouched, costing a full re-review round. cleo review check (and the merge-close gate built on it) now carries a verdict to the new head when every PR commit added since the verdict head is a merge of the base and the packet rebuilt now hashes the same under the old head, so the PR's own merge-base diff and criteria are unchanged. Carried verdicts are listed with the head they came from. An ordinary commit, a conflict resolution that changes the diff, a force-push, an edited criterion or an unreadable commit graph still leaves them stale.
