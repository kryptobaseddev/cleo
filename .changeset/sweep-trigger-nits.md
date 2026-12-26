---
id: sweep-trigger-nits
tasks: [T14827]
kind: fix
summary: the review sweep trigger starts nothing on --withdraw, reads the project root once, and survives a failed spawn
---

Review nits from #3088: `cleo review request --withdraw` no longer starts a refresh (nothing is pending after a withdrawal), `cleo review verdict` reads the project root once, and the detached sweep child has an `error` listener so a failed spawn cannot crash the command. The no-gh-credentials test now runs the real sweep start instead of mocking it.
