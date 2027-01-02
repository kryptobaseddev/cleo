---
id: t16857-knowledge-set
tasks: [T16857]
kind: test
summary: "A synthetic knowledge set and a checker that judge packed formats for knowledge alike"
---

`scripts/bench/knowledge-set.mjs` builds invented records with history, rights, conflicts and hard
text, and questions with known answers. `scripts/bench/knowledge-check.mjs` judges any packed format
on them: byte-exact recovery, reading one record, rights, what is in force, and damage. Thirty
questions are held back. Generated sets repeat templates and give no compression ratio.
