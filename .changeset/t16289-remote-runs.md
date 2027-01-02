---
id: t16289-remote-runs
tasks: [T16289]
kind: feat
summary: Tests, type checks and builds of an exact commit can run on a remote host instead of the development machine
---

`scripts/remote/run` sends a commit to a runner host, runs the named vitest files, the type check, a build or a command in a virtual machine of its own, and brings back the exit code, the logs and a manifest that names the commit and the hash of every log. A commit that is not on GitHub goes only to the host and is deleted there when the job ends. A project that sets `testing.remoteCommand` in `.cleo/project-context.json` has its workers told to run heavy work there first.
