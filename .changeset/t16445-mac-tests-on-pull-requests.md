---
id: t16445-mac-tests-on-pull-requests
tasks: [T16445]
kind: perf
summary: "Pull requests run only Mac-specific and changed tests on macOS, in two shards instead of ten; the full macOS suite runs on main once a night and before a release when that run is red or older than 24 hours. A macOS runner now runs two test files at a time, and creating a worktree in a temp folder no longer waits for Time Machine."
---
