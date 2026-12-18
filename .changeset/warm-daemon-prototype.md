---
id: warm-daemon-prototype
tasks: [T15090]
kind: perf
summary: "warm CLI daemon prototype (opt-in, CLEO_WARM=1): show, find, next and current answered by a resident process over a 0600-token Unix socket, with silent fallback to the direct path"
---

Every `cleo` call pays Node boot, module loading and the store open (about
0.9-1.3 s on the cleocode store). The prototype keeps one process resident with
the CLI loaded and the stores open, and runs each request through the same CLI
entry the direct path uses, with the caller's argv, cwd, environment, parent
pid and TTY flags, so envelopes, stderr and exit codes match the direct path.

- `dist/cli/warm-daemon-entry.js` starts the daemon (by hand in this
  prototype) on `<cleoHome>/run/warm.sock`; a fresh random token is written to
  `warm.token` (mode 0600, directory 0700) at every start.
- `bin/cleo.js` sends show, find, next and current to it only when
  `CLEO_WARM=1`. No daemon, a refusal (token, version skew, changed install,
  unsupported verb) or no first frame within 3 s runs the direct path instead.
- `crates/cleo-warm-client` is a std-only native client (not yet packaged):
  Node's own boot exceeds the 50 ms target.
- Terminal identity: the memoised ppid-chain anchor is now keyed by the parent
  pid, so one process serving many callers never reuses another caller's
  terminal.

Measured on a copy of the cleocode store (p50): show 910 -> 26 ms and current
971 -> 20 ms through the native client; find and next 1164/1282 -> 159/160 ms
(their domain work, T15079). Design: spec `cli-warm-daemon`.
