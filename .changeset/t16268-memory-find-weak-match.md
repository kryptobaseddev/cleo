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

`node scripts/bench/memory-evidence.mjs` measures this with sixty frozen questions about invented memories, half to tune on and half held out. Before the change, on the tuning half:

| | `memory find` | briefing |
| --- | --- | --- |
| 14 questions with an answer: right entry shown | 9 | 7 |
| of these, shown first | 8 | 1 |
| 16 questions without an answer: hits shown all the same | 13 | 16 |

The figures for each kind of question are in `scripts/bench/memory-evidence-baseline.json`. The limit of two thirds was chosen on the tuning half only, and the held-out half is not reported yet.
