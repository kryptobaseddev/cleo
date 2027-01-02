---
id: t16941-ranking
tasks: [T16941]
kind: fix
summary: "cleo memory find ranks decisions, patterns, lessons and observations on one scale and finds the needed entry first more often."
---

Each table had its own places, so the first hit of every table counted the same,
however weak it was. Then the list was sorted by how many words of the question
stand in the title, where "in" and "is" counted too, also inside other words.

All texts found now get one BM25 score. A title that holds the whole question
still leads. Age only settles what is nearly equal. On a set of 3,000 invented
records the needed entry is among the first five for 148 of 155 questions instead
of 102. On 148 real searches nothing measurable changed.
