---
id: t15068-decrypted-bundles
tasks: [T16795, T15068]
kind: fix
summary: "An encrypted backup no longer lies unencrypted beside the output file or in the temp folder"
---

`cleo backup export --encrypt` wrote the whole archive, secrets included, unencrypted beside the
output file before it encrypted it, together with the copies of the stores. `cleo backup import` and
`cleo backup inspect` wrote decrypted archives as well. A kill left them there.

Export and import now work in a private folder below CLEO's cache folder that only you can read.
It is removed at every end, and after a kill by the next CLEO command that uses this place. An
archive can be larger than the memory, so it is not kept in memory; the cache folder needs room for
it. `cleo backup inspect` and bundles of the old format stay in memory.

An interrupted run of an earlier version may have left `<output>.partial-tar` or a folder
`.cleo-export-*` beside an output file, or a folder `.cleo-import-*` beside the CLEO home. They hold
unencrypted data. Delete them.
