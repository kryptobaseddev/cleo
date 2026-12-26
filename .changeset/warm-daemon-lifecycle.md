---
id: warm-daemon-lifecycle
tasks: [T15091]
kind: feat
summary: "cleo daemon warm start, stop and status manage the warm CLI daemon; a client that finds none starts one detached and runs its own call on the direct path"
---

The warm CLI daemon (T15090) had to be started by hand. Now:

- `cleo daemon warm start` spawns it detached and waits until it answers. A
  second start is refused (`E_WARM_DAEMON_RUNNING`) while a daemon answers on
  the socket or another start holds the start lock (`<cleoHome>/run/warm.lock`).
- `cleo daemon warm stop` stops it (SIGTERM, then SIGKILL after 8 s); only a
  daemon that answers on the socket is signalled.
- `cleo daemon warm status` reports running or starting, pid, version, served
  count and RSS, from the state file the daemon writes after every request.
- With `CLEO_WARM=1`, a client that finds no daemon, or a crashed one, starts
  one detached (one start per user at a time) and runs its own call on the
  direct path: about 1 ms added to that call. `CLEO_WARM_AUTOSTART=0` turns
  this off. A daemon that exits on its idle window or memory cap is replaced by
  the next call that misses.
- The daemon runs under T15059 supervision (`bin/warm-daemon.js --supervise`):
  a heap cap, a memory ceiling on its physical footprint
  (`CLEO_WARM_CEILING_MB`, default 2048), a maximum lifetime, and a guard
  that stops it if the supervisor dies.
