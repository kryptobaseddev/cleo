---
id: sweep-infra-failure-stand-in
tasks: [T14693]
kind: fix
summary: "the merge sweep treats a job the CI infrastructure ended (runner lost, job timeout with no failed test, runner shutdown) as not the PR's failure and lets a later green main run stand in"
---

A required job that failed because its hosted runner lost communication with
GitHub, because it exceeded its maximum execution time before any test failed,
or because its runner shut down decided nothing about the PR. The sweep read
only the job log, which GitHub often never uploads for a lost runner, and so
blamed the PR and refused every later green main run as a stand-in. It now
reads the job's failure-level check-run annotations too: when every one is
GitHub's own infrastructure notice and no readable log names a failed test,
the job counts as untested, like a cancelled run, and a later green main run
that contains the merge commit stands in. A job with a real failing test is
still never stood in for.
