---
id: t16567-search-keeps-export-current
tasks: [T16567]
kind: chore
summary: "An ordinary search, fetch or feedback no longer makes an AKB memory export count as outdated"
---

Off by default, and no command reaches it. An export now names two digests of its source.
The smaller one leaves out usage and learning logs, maintenance queues, sessions, transcripts
and messages, and decides whether the file may answer. The full one still covers everything
and alone says whether the file is a complete copy. Exports made before this are refused and
have to be made again.
