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
both heads, and so is a hash of the exact changed lines, byte for byte (`patch-id` ignores
whitespace, so the second hash keeps a one-character change inside a string from carrying; git output
is read as latin1, so no byte is lost to UTF-8 decoding). The diffs are taken with `--no-renames`,
`--no-textconv` and `--ignore-submodules=none`, so a clone's diff drivers or submodule settings do not
change them. A hunk whose pre-image (its context and removed lines) matches more than one place in its
base file never carries: the same text applied in another, identically framed place would otherwise
read as the same diff.

It fails closed: a change to the diff, a merge whose conflict resolution changes it, a binary or
empty diff, a head the clone does not have, or any failure to compute either fingerprint leaves the
verdict stale.

The carry is visible and audited, and the stored verdict is not rewritten. `cleo review check` lists
each carried verdict under `carried` with the original SHA, the new SHA and the patch-id, and each
carry is recorded once as a `review.carry-forward` audit row on the task, keyed by a row id derived
from verdict, new head and patch-id (concurrent checks write it once); a carry whose row cannot be
written is not applied, and a dry run (`cleo done --from-merge --dry-run`, `review dispatch` without
`--execute`) writes none. Every carried verdict on the head is listed, including a carried unmet that still blocks a later
met. The merge sweep and the review dispatch show the same `carried` entries in their output (a carried
criterion is not dispatched again), and the post-merge linkage check, the merge train's named-reviewer
wait and `cleo review verdict --answers` read verdicts the same way, so a carried unmet can be
answered by id on the new head.

Known limits: a semantic conflict with main that changes nothing in the PR's diff or its context
carries by design (CI is the backstop), and after a true merge-commit merge to base the diff is empty
and the verdict stays stale.
