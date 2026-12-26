---
id: warm-find-next-row-cache
tasks: [T15095]
kind: perf
summary: "warm daemon serves find and next, from task rows it keeps until the store changes"
---

The warm CLI daemon (opt-in, `CLEO_WARM=1`) now serves `find` and `next` as
well as `show` and `current`. Their cost inside the daemon was reading and
parsing the whole task population on every request, so the daemon keeps each
`queryTasks` result between requests and answers from it only while nothing
can have changed it:

- A read-only probe connection per store reads `PRAGMA data_version` before
  each lookup. Any commit to the store by another connection (another process,
  or the daemon's own request handles) moves it and drops every kept result, so
  a write is seen by the next read.
- A store file replaced on disk (a restore) reopens the probe and drops them.
- A result expires at the earliest live claim lease it was read against, so a
  lapsed lease reads `pending` with no write in between.
- Each read gets a private copy, so a caller that mutates a task never changes
  the next read. Direct (non-daemon) runs never cache.

Measured on a copy of the cleocode store through the native client (p50/p95):
find 72/78 -> 19/25 ms, next 70/77 -> 18/24 ms, with envelopes identical to the
direct path.
