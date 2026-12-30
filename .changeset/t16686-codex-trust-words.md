---
id: t16686-codex-trust-words
tasks: [T16686]
kind: fix
summary: cleo goal status no longer asks to trust a Codex hook it reports as trusted
---

- `continuationWarning` keeps three things apart. With a trust record and no Stop yet it says that this is normal until the first turn ends; it asks for trust only where no record is seen; a goal that is paused or waits gets no such warning.
- A running goal that is bound to no session is named as that, with `cleo goal resume`.
- `driver.hook` uses the hook file the goal runtime shows, when CLEO's journal has none, and reads a trust record as the runtime does: one that is switched off is none.
- A session that still works in CLEO while no Stop arrives is named as that. It is no longer offered to be resumed a second time.
- `cleo goal start` does not ask again for a trust Codex already has on record.
