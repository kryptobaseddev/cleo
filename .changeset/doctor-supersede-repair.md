---
id: doctor-supersede-repair
tasks: [T15660]
kind: feat
summary: "cleo doctor knowledge finds and repairs broken supersede links in memory"
---

`cleo doctor knowledge` now checks how decisions and session summaries replace
each other. Every repair has a dry run, a receipt and a rollback.

- Repaired automatically: a decision that supersedes itself, a link to a missing
  decision, a missing backlink, and session summaries that say nothing or are
  exact copies.
- Listed for an agent and never changed automatically: links whose wording looks
  like a narrowing or shares few words, current decisions whose text declares a
  replacement, look-alike decisions, and extractor-inferred observation edges.
- An agent can remove a wrong link with a reviewed source; the pair is then not
  proposed again.
