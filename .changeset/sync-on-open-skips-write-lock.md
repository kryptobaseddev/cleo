---
id: sync-on-open-skips-write-lock
tasks: [T15633]
kind: perf
summary: "Read commands on a store with sync on no longer wait behind other writers to open it"
---

A store at head opens without the cold-open writer lease (T14210), but any
sync flag that was on counted as schema work. With cloud sync enabled, every
command claimed the lease on both stores and then took the write lock again
for the timestamp and replica-binding checks, waiting behind every other
writer each time. Those steps now decide from reads whether they have
anything to write, and only a store that owes work takes the lock. Binding the
global project registry, which writes no schema, no longer claims the lease.
