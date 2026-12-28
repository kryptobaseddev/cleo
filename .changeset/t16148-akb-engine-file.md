---
id: t16148-akb-engine-file
tasks: [T16148]
kind: chore
summary: "the AKB 0.13.0 engine is vendored as one checked file for the memory pilot"
---

Internal groundwork for the AKB memory export: the engine file is pinned by its digest
and runs only from the bytes that were checked. It opens stores read-only unless the
export asks to write, and never in the default CLEO home. No command uses it yet.
