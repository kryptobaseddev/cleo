---
id: t16554-ledger-format-2
tasks: [T16554]
kind: feat
summary: "Sync can read a private change that names the shared change made with it; nothing writes that yet"
---

A local write that changes shared and private rows becomes one transaction in each stream of readable sync. The private one can now carry the id of the shared one in the signed field `shared` (transaction format 2). The signed test vectors ship as `@cleocode/contracts/ledger/vectors.json`. What sync writes and sends is unchanged.
