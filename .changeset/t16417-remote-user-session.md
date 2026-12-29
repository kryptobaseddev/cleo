---
id: t16417-remote-user-session
tasks: [T16417]
kind: fix
summary: The tests and the command of a remote run have a systemd user session, so the packed install smoke can run there
---

A remote run started its steps without a login, so `systemd-run --user` had no manager to talk to and `scripts/packed-install-smoke.mjs` stopped at its first command. `scripts/remote/vm.sh` now starts a user session before the tests and the command; when none comes up, the log says so and the steps still run. `/tmp` is on disk there, as on CI: in memory, its files counted against the 4 GiB limit of each packed command.
