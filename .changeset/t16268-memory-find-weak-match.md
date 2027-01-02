---
id: t16268-memory-find-weak-match
tasks: [T16268]
kind: feat
summary: cleo memory find says how many words of your question its best hit holds, and marks a weak match
---

A list of hits read like an answer even when the hits were about something else. The reply of `cleo memory find` now carries `wordsCovered`, such as `{"best":1,"of":4}`: how many of the question's words the best returned hit holds in its stored text. Common words and words of one or two letters, such as CI, DB and UI, are not counted.

When every hit is a partial match and none holds two thirds of the words, the reply also carries `weakMatch: true`. Then ask again in other words, or treat the hits as unproven. A question of one counted word gets no mark, and neither does a reply with a hit that matched whole, matched parts of words, came by a link or replaced the entry that was found. This holds for project memory, lessons, the main brain and documents. No hit is hidden or moved. It adds 33 bytes to a reply, or 50 with the mark. The ct-cleo skill says so too, and this change moves it from 2.72.0 to 2.73.0, with the template headers and the manifest.

It compares words and nothing else, so it cannot tell three things:

- An answer in other words may be marked as well.
- A missing detail is not marked. Ask what a ferry costs, and an entry about the ferry that names no price holds most of the words.
- A missing source is not marked. Read the entry before you cite it.

A reply without the mark is therefore no proof of an answer. A briefing is never told the question, so it does not change.

`node scripts/bench/memory-evidence.mjs` measures this with sixty frozen questions about invented memories, half to tune on and half held out. The runs record the number of hits, the first hit and the places of the right entry and of the misleading one. These are alike before and after the change in all 120 answers. The source ranks of the first hit changed in 27 of them.

| | `memory find`, tuning | `memory find`, held out | briefing, tuning | briefing, held out |
| --- | --- | --- | --- | --- |
| 14 questions with an answer: right entry shown | 9 | 9 | 7 | 6 |
| of these, shown first | 8 | 8 | 1 | 1 |
| 16 questions without an answer: hits shown all the same | 13 | 13 | 16 | 16 |
| of these, marked as a weak match | 4 | 4 | never | never |

The mark catches less than a third of the lists that support no answer, mostly for questions in the store's own vocabulary. Missing details, missing sources and lists with one linked hit are not marked. No list that held the right entry was marked. In the held-out half, two lists were marked where the store had the answer in other words and the list did not show it.

The limit of two thirds was chosen on the tuning half. The held-out half was read once, after the rule was fixed, and the rule is not to be tuned further on these questions. The figures for each kind of question are in `scripts/bench/memory-evidence-baseline.json`.
