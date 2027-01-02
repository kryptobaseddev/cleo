---
id: t16860-nexus-receipt
tasks: [T16860]
kind: feat
summary: "`cleo launchpad status` says signed in, expired, missing or copied from a local receipt of the last Cleo Nexus answer."
---

A sign-in, `cleo status` and every `cleo cloud` command keep what the server answered about the stored sign-in in `nexus-receipt.json`: the time, the account, the state of this computer and the key version, and no secret. A refusal is kept with its reason; being offline changes nothing. A receipt for another sign-in, account or key does not count.
