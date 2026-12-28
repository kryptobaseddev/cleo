---
id: t16149-warm-memory-reads
tasks: [T16149]
kind: perf
summary: 'cleo memory find and cleo memory fetch are answered by the warm CLI daemon when one runs.'
---

The shell launcher, the native client and the Node client send both reads to the
daemon, with the same envelope, stderr and exit code as the direct CLI. A flag
that is not known to only read, `--session` and `--idempotency-key` still go to
the direct CLI. A read of the global store is counted once: a request the caller
gave up on before the daemon accepted it does not run, and an accepted one is
never sent again.
