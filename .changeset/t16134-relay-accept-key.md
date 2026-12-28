---
id: t16134-relay-accept-key
tasks: [T16134]
kind: fix
summary: cleo cloud listen checks the relay's receipts for every project without a flag
---

In relay-direct mode `cleo cloud listen` now reads the project's accept key from
the relay itself after its first poll, and refuses a receipt that another key
signed. Until it has the key it runs no call and the log says what to do
(`E_RELAY_KEY_MISSING`, `E_RELAY_KEYS_UNAVAILABLE`). `--relay-pubkey` still wins.
A relay that does not list the project's key now needs that flag; before, such a
listener ran with a warning.
