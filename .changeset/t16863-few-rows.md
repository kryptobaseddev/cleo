---
id: t16863-few-rows
tasks: [T16863, T16895]
kind: fix
summary: "A learning pass writes each link once and sends thousands of rows instead of hundreds of thousands. Learned links now lead to the memory they mean."
---

Step 9b of memory consolidation wrote three rows for every pair of retrievals,
and each row was sent to the other computers: 915,093 for one pass on a large
store. It now adds the pairs up in memory and writes two rows for each link. A
pass writes at most 1,500 links; `retrievalsLeft` says how much waits. A new
link is made from a weight of 0.05 on. Smaller sums are not carried over to the
next pass.

Each computer counts only the retrievals it made itself, so none counts twice.

Learned links to decisions, lessons and patterns carried the id of an
observation that does not exist, so 85 of 100 led nowhere. They now carry the id
of the entry's node, and an entry without a node gets no link.
