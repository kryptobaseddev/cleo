---
id: native-warm-client
tasks: [T15232]
kind: perf
summary: "Skip Node startup for installed CLI help, version and warm reads"
---

POSIX installs select an optional native client for their platform. Root help
and version work offline. Eligible reads use a matching warm daemon and fall
back to the CLI on refusal or timeout. CI and tests require explicit opt-in.
