---
id: docs-preserve-byte-order-mark
tasks: [T13653]
kind: fix
summary: "Keep a leading UTF-8 byte order mark when fetching a document"
---

A document that began with a byte order mark lost three bytes when fetched.
The decoded body now includes those bytes so it matches the stored SHA-256
after a legacy backfill and on ordinary reads.
