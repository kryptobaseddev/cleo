---
id: t16268-memory-evidence-baseline
tasks: [T16268]
kind: test
summary: a frozen set of sixty questions and a script that measures what memory answers when it does not know
---

`node scripts/bench/memory-evidence.mjs` fills a temporary store with invented memories and asks sixty questions of `cleo memory find` and of the memory section of a briefing. Some have an answer in the store and some have none. It reports, for each kind of question, whether the right entry came back and at which place, how many questions without an answer still got hits, and the scores and word coverage of each first hit.

The questions are split into a part to tune on and a part held out. Nothing in the product changes and no threshold is chosen.
