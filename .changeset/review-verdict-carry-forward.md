---
id: review-verdict-carry-forward
tasks: [T14908]
kind: fix
summary: A review verdict carries forward to a new PR head when the PR's net diff is unchanged (a push that only merges main in)
---

A push that only merged main into a PR branch (to pick up a CI fix) moved the head, and
`cleo review check` then marked every acceptance-criteria verdict stale: verdicts bind to the head
the reviewer judged. On the night of 2026-12-13 that held eight approved PRs whose diffs had not
changed.

A verdict recorded on an older head now counts on the current head when the PR's net diff is the one
the reviewer read: the `git patch-id --stable` of `git diff merge-base(base, head)..head` is equal on
both heads, and so is a hash of the exact added and removed lines (`patch-id` ignores whitespace, so
the second hash keeps a one-character change inside a string from carrying).

It fails closed: a change to the diff, a merge whose conflict resolution changes it, a binary or
empty diff, a head the clone does not have, or any failure to compute either fingerprint leaves the
verdict stale.

The carry is visible and audited, and the stored verdict is not rewritten. `cleo review check` lists
each carried verdict under `carried` with the original SHA, the new SHA and the patch-id, and each
carry is recorded once as a `review.carry-forward` audit row on the task; a carry whose row cannot be
written is not applied. The merge sweep, the post-merge linkage check and the review dispatch read
verdicts the same way.
