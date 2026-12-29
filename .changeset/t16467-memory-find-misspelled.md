---
id: t16467-memory-find-misspelled
tasks: [T16467]
kind: feat
summary: cleo memory find finds a memory when a word of the question is misspelled
---

`cleo memory find ledgr` said that nothing is known, although memories about a ledger were stored. When a question finds nothing, words that no memory holds are now replaced by the nearest stored word and the search runs once more. The reply names them, such as `"searchedInstead":[{"word":"ledgr","used":"ledger"}]`, so nobody takes the hits for an exact match.

A question that finds something takes the same path as before. The second try reads the word lists of the full-text indexes that are there already: no new table and no migration. A word counts only when a memory that the search may show holds it. Words of retired or hidden memories are neither used nor named.

Finding the nearest word took 77 to 101 ms for one word among 57,000 invented ones in 10,000 memories, and about 25 ms for each further word. The second search comes on top and takes as long as any other. This was measured on the new function alone, in memory, not on the whole command.

What it does not do:

- One wrong, missing or extra letter in five is close enough, and so are two swapped neighbours. Words under four letters and anything written with a digit, such as a task id, stay as they are.
- The nearest word comes from the project's memories. A word that stands only in a document or in the main brain is not suggested.
- A question that finds something by its other words gets no second try.
- More than five unknown words are left alone.
- `--exact-only`, and callers that do not ask for partial matches, get no second try.
