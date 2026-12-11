---
id: verify-waive-pr
tasks: [T14821]
kind: fix
summary: "cleo verify --waive takes --pr, so a task two merged PRs cite can be waived for the PR that was picked"
---

`cleo verify --waive` read the done plan without the PR the task will close with, so a task whose plan
was `pr-ambiguous` (two merged PRs cite it) never showed the `pr-unverified` blocker that
`--plan --pr` shows, and the waiver was refused. `--waive` now accepts `--pr <n>` and judges the
blocker against the plan derived for that PR; without `--pr` nothing changes, and a `--pr` that is not
a positive number is refused before anything is written.

The waiver now stores that PR (`prNumber`), `cleo done --plan` and `cleo complete` read it back, and the
printed next step is `cleo done <id> --pr <n>`, so a task two merged PRs cite (VidaPeps T242, T660, T741)
is no longer left pr-ambiguous after it is waived. The ct-task-executor skill documents the flag.
