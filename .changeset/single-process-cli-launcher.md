---
id: single-process-cli-launcher
tasks: [T15072]
kind: perf
summary: "an installed cleo on macOS and Linux runs each command in one node process instead of two, about 120 ms faster per call"
---

`bin/cleo.js` boots node once only to start the CLI in a second node process
with `--max-old-space-size` (a V8 heap cap cannot be set after startup, and
`#!/usr/bin/env -S node …` breaks BusyBox). On a POSIX install, postinstall
now rewrites the installed copy's first line into a `#!/bin/sh` prelude that
sources `bin/launcher.sh` with the cap chosen at install time: sh starts node
once with the cap and stays only to turn a heap abort into the same
`E_CLI_ABORTED` envelope with exit 1 and to forward signals. `node
bin/cleo.js`, Windows and installs whose postinstall was skipped keep the
two-process shim. The prelude finds the package from `$0` at run time, so a
moved or copied install keeps working, and without `bin/launcher.sh` it falls
back to `exec node bin/cleo.js`. The hot-commands bench's user runs now exec
the bin (as `cleo` on PATH does) beside `node bin/cleo.js` runs. Measured on a copy of the cleocode store, alternating runs:
`cleo show` p50 1123 ms to 1000 ms.
