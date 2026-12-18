---
id: warm-daemon-prototype
tasks: [T15090]
kind: perf
summary: "warm CLI daemon prototype (opt-in, CLEO_WARM=1): show and current answered by a resident process over a 0600-token Unix socket, with silent fallback to the direct path"
---

Every `cleo` call pays Node boot, module loading and the store open (about
0.9-1.3 s on the cleocode store). The prototype keeps one process resident with
the CLI loaded and the stores open, and runs each request through the same CLI
entry the direct path uses, with the caller's argv, cwd, environment, parent
pid and TTY flags, so envelopes, stderr and exit codes match the direct path.

- `bin/warm-daemon.js` starts the daemon (by hand in this
  prototype) on `<cleoHome>/run/warm.sock`; a fresh random token is written to
  `warm.token` (mode 0600, directory 0700) at every start.
- `bin/cleo.js` sends show and current to it only when `CLEO_WARM=1`. No
  daemon, a refusal (token, version skew, changed CLI or core install,
  unsupported verb, request deadline) or no first frame within 3 s runs the
  direct path instead.
- A failing command ends only its request: inside the daemon the CLI's error
  exit uses the request's exit, not core's process-wide `exitProcess`, so the
  daemon keeps its signal handlers and shared workers. Error envelopes, stderr
  and exit codes match the direct path.
- Each request has a deadline (`CLEO_WARM_REQUEST_MS`, default 30 s); a hung
  request is answered and the daemon closes, so it cannot wedge the queue.
- `crates/cleo-warm-client` is a std-only native client (not yet packaged):
  Node's own boot exceeds the 50 ms target.
- Terminal identity: the memoised ppid-chain anchor is now keyed by the parent
  pid and its start time, and bounded to 64 entries, so one process serving
  many callers never reuses another caller's terminal, even after pid reuse.

Measured on a copy of the cleocode store (p50): show 982 -> 29 ms and current
1075 -> 23 ms through the native client. find and next stay on the direct path
until their own work fits (T15095). Design: spec `cli-warm-daemon`.
