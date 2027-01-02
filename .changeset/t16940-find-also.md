---
id: t16940-find-also
tasks: [T16940]
kind: feat
summary: "cleo memory find takes up to eight other wordings of the same question with --also, and answers with one list."
---

Search goes by words, so an entry that says it differently was found only when the
agent asked again. `cleo memory find "question" --also "other words" --also "..."`
asks everything in one call. The first three hits of the question stay in front,
`foundBy` names the wording of a hit the question missed, and `wordsCovered` names
the wording that fits best. Filters, history and rights hold for every wording.
MCP: `also`, a list.
