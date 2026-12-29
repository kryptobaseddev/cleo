---
id: t16268-memory-find-weak-match
tasks: [T16268]
kind: feat
summary: cleo memory find says how many words of your question its best hit holds, and marks a weak match
---

A list of hits read like an answer even when the hits were about something else. The reply of `cleo memory find` now carries `wordsCovered`, such as `{"best":1,"of":4}`: how many of the question's words the best returned hit holds in its stored text. When a question of two or more words has no hit that holds two thirds of them, the reply also carries `weakMatch: true`. Then ask again in other words, or treat the hits as unproven. This holds for project memory, lessons, the main brain and documents. No hit is hidden or moved. It adds 33 bytes to a reply, or 50 with the mark. The ct-cleo skill says so too and moves to 2.72.0, with the template headers and the manifest.

It compares words and nothing else, so it cannot tell three things:

- An answer in other words is marked as well.
- A missing detail is not marked. Ask what a ferry costs, and an entry about the ferry that names no price holds most of the words.
- A missing source is not marked. Read the entry before you cite it.

A reply without the mark is therefore no proof of an answer. The limit was chosen on the tuning half of the frozen questions in `scripts/bench/memory-evidence.json`. A briefing is never told the question, so it does not change.
