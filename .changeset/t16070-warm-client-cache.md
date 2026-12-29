---
id: t16070-warm-client-cache
tasks: [T16070]
kind: perf
summary: Releases reuse the native CLI clients of an unchanged source instead of waiting for macOS runners
---

The five native clients are cached under a hash of their source (both crates, every
migration lineage, Cargo files, toolchain, workflow). Each client carries that hash, and
the release refuses one built from another source. A main push keeps the cache warm.
