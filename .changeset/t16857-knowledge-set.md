---
id: t16857-knowledge-set
tasks: [T16857]
kind: test
summary: "A synthetic knowledge set, a checker for packed formats, and a runner that asks agents about them"
---

`scripts/bench/knowledge-set.mjs` builds invented records with history, rights, conflicts and hard
text: a hand-written core, made sets of up to 30,000 records, values around the usual size borders
and two quizzes, one of them unseen. Answers lie in a file of their own.
`scripts/bench/knowledge-check.mjs` judges any packed format on them, as a module or a program, in
a file or a folder: byte-exact recovery, single reads, old revisions and states, saves and what one
costs, a save that is killed, rights, withdrawal, damage and stale copies. What a format does not
offer counts neither as passed nor as failed. Made text gives no compression ratio.
`scripts/bench/knowledge-ask.mjs` asks a model about such a text without a word on how it is written,
and counts right, unknown, wrong and leaked answers and the tokens that were reported. It calls a
model only with `--max-calls`.
