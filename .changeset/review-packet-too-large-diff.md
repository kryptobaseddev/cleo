---
id: review-packet-too-large-diff
tasks: [T15609]
kind: fix
summary: "cleo review packet reads a PR diff over GitHub's 20,000-line limit from local git"
---

GitHub answers `gh pr diff` with HTTP 406 `too_large` for a diff over 20,000
lines, and `cleo review packet` reported it as `E_CLEO_NOT_FOUND` with a hint
about authentication. The packet now computes the same three-dot diff from local
git, fetching the PR's base and head when the clone lacks them, and gives the
same packet sha gh's diff would. It refuses with `E_PR_DIFF_TOO_LARGE` when
`origin` serves another head than gh reports, or when git cannot compute the diff.
