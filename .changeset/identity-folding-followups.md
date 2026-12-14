---
id: identity-folding-followups
tasks: [T14859]
kind: fix
summary: A reviewer handle with an accent or a zero-width character is still recognized as the task's author, non-Latin handles no longer collapse to one key, and the confusables table drops non-look-alikes
---

The author/reviewer comparison key (`identityKey`) now decomposes with NFKD and removes combining
marks, zero-width and other format characters, control characters and whitespace before the
look-alike table, so `Cléo-Dev` is refused as the author of a `cleo-dev` task. A handle with no
Latin letter or digit left (CJK-only, say) falls back to its NFKC-lowercased raw string, so two
different such agents no longer share an empty key. The table drops п→n, г→r, η→n and γ→y, which
are not look-alikes, and adds н→h. `judgeReviewVerdicts` compares reviewers by the folded key and
never treats two verdicts that both lack a session id or agent id as one reviewer.
