---
id: warm-daemon-default
tasks: [T15128]
kind: perf
summary: "Serve common CLI reads through the warm daemon by default"
---

The first miss for `show`, `find`, `next`, `current` or `list` runs directly and starts
a daemon for later reads. `--version` and `--help` only use an existing daemon. Writes
still run directly. Failed automatic starts back off for 30 seconds.
Use `CLEO_WARM=0` to bypass the daemon or `CLEO_WARM_AUTOSTART=0` to use only
an existing daemon. CI and test runners stay on the direct path unless
explicitly enabled with `CLEO_WARM=1` or `CLEO_WARM_AUTOSTART=1`.
