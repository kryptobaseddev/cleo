---
id: t13110-t13105-vault-messages
tasks: [T13110, T13105]
kind: fix
summary: The vault names a Cleo Nexus server that predates device-created first keys, and cloud vault and cloud activity show labelled forks and forced lease takes
---

A Cleo Nexus server from before cleo-nexus #33 refuses every project key a device creates with 403
`session-required`. That includes the first key of a project the device's own user registered.
`cleo cloud push` reported this as "the project already has a key, but it has not been shared with
this account", which is wrong there and points the user at the wrong fix. A server with #33 never
answers the first-key request this way: a project that already has a key answers `rotation-stale`
first. So the refusal now names its real cause, a server that does not let a device create a
project's first key. The remedy is to update Cleo Nexus or to create the key from a signed-in session.
"Not shared" is still said where a key is known to exist (T13110).

`cleo cloud vault` now marks each labelled fork in its lineage (`fork: true` on the snapshot) and
gives the same `W_NEXUS_VAULT_FORK` warning as `cleo cloud verify`; before, only verify showed it.
Once the forcing push has handed the lease back, both commands now still name the device and
replica the lease was taken from, using the server's `lease.force_take` record. `cleo cloud
activity` items now carry the server's `detail` and a one-line `note`, for example `taken by force
from a-laptop (replica …)`, and the human output appends it (T13105).
