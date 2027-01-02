---
id: t16857-knowledge-set
tasks: [T16857]
kind: test
summary: "A synthetic knowledge set and a checker that judge packed formats for knowledge alike"
---

`scripts/bench/knowledge-set.mjs` builds invented records with history, rights, conflicts and hard
text: a hand-written core, made sets of up to 30,000 records, values around the usual size borders
and two quizzes, one of them unseen. Answers lie in a file of their own.
`scripts/bench/knowledge-check.mjs` judges any packed format on them, as a module or a program:
byte-exact recovery, reading one record or an old revision, a view for an agent, saves, rights,
withdrawal, damage and stale copies. What a format does not offer counts neither as passed nor as
failed. Made text gives no compression ratio.
