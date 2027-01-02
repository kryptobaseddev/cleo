---
id: t16689-words-of-pasted-codex-goals
tasks: [T16689]
kind: fix
summary: A goal pasted into Codex keeps the owner's full words in CLEO, not only the path of the file Codex put them in
---

Codex writes a long or pasted goal into a file and keeps only a sentence with its path. CLEO now
stores the text of those files with the goal, with a checksum and without secrets. Goals stored
before are completed at the next read while their files exist. `cleo goal status --text` and a
takeover give the full words. `cleo goal status --open` names a file that is gone or larger than
1 MiB.
