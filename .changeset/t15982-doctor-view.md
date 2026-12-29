---
id: t15982-doctor-view
tasks: [T15982]
kind: fix
summary: "Distinguish a changing store from damage during read-only doctor checks."
---

Doctor retries a changing diagnostic copy and asks for a retry if writes
continue. Repair still verifies the original files byte for byte.
