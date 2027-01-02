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
a file or a folder: byte-exact recovery, single reads, old revisions and states, saves and what is
read after them, a save that is killed, rights, withdrawal, damage and stale copies. A view is
lossless when its own way back gives every entry it has to show, from the text alone, and what it
says besides is printed for a person to approve. Sizes count names and are those of text that
nobody can know. What a format does not offer counts neither as passed nor as failed, and a view may
say that it is partial. A candidate from a file is "source not read" instead of passed, until somebody
approves the digest of its code. Made text gives no compression ratio. `knowledge-broken.mjs` holds the candidates that must be caught.
`scripts/bench/knowledge-ask.mjs` asks a model about such a text without a word on how it is written,
and counts right, unknown, wrong and leaked answers, scored by the rules in `knowledge-score.mjs`,
and the tokens that were reported. It calls a model only with `--max-calls`.
A view may also be exact with the help of the store: its `recover` fetches the rest and refuses what
changed. `scripts/bench/knowledge-choose.mjs` checks choosers, which pick the entries for one
question, and counts without a model how often the proof was among them, also for a second wording
that shares no word of more than four letters with the proof, names and function words aside. `.github/workflows/knowledge-large.yml` runs the large
sets when a person starts it.
A model may write searches for a question (`--rewrite`), and `scripts/bench/knowledge-phrase.mjs`
lets it write other wordings for one revision at a time, which a chooser may search too. Every result
names the digest of the questions and of the scoring rules.
