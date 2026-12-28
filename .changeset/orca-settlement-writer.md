---
id: orca-settlement-writer
tasks: [T16055]
kind: fix
summary: "An Orca worker retry waits for a competing database writer before recording the previous worker’s exit."
---

Two retries could both fail before either launched a replacement. Cleo now takes
the write lock before checking the exit record. If the database stays busy,
the error names SQLITE_BUSY and tells the caller to reload the exact worker.
