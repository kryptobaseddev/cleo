---
id: t16467-memory-find-misspelled
tasks: [T16467]
kind: feat
summary: cleo memory find finds a memory when a word of the question is misspelled
---

`cleo memory find ledgr` said that nothing is known, although memories about a ledger were stored. When a question finds nothing, words that no memory holds are now replaced by the nearest stored word and the search runs once more. The reply names them, such as `"searchedInstead":[{"word":"ledgr","used":"ledger"}]`, so nobody takes the hits for an exact match.

A question that finds something takes the same path as before; a test holds the hits of the sixty frozen questions, recorded with the old code. The second try reads the word lists of the full-text indexes that are there already, and the texts of the main brain: no new table and no migration. A word counts only when an entry that this very search may show holds it, under its type, agent and date filters. Other words are neither used nor named. `wordsCovered` counts the words as you wrote them, so a replaced word is not covered.

Median of five searches in one warm process, on a Mac, with 5,000 synthetic project memories and 2,000 in the main brain, two runs each:

| Question | before | after |
| --- | --- | --- |
| finds something (`ledger`) | 8.7 and 8.6 ms | 9.2 and 8.3 ms |
| misspelled (`ledgr`), whole second try included | 3.1 and 2.9 ms, nothing found | 46.7 and 44.1 ms, ten found |
| nothing near | 2.0 and 2.0 ms | 33.3 and 31.5 ms |

What it does not do:

- One wrong, missing or extra letter in five is close enough, and so are two swapped neighbours. Words under four or over 32 letters and anything written with a digit, such as a task id, stay as they are, and so does a question of more than ten such words.
- It looks at the first 100,000 words of each project index, in alphabetical order, and at the first 4,000 characters of the 2,000 newest main-brain entries. The help says so.
- A word that stands only in a document is not suggested.
- A question that finds something by its other words gets no second try: `checkpont flush` still shows the partial matches for "flush".
- `--exact-only`, and callers that do not ask for partial matches, get no second try.
