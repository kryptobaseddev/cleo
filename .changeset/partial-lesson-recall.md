---
id: partial-lesson-recall
tasks: [T15579]
kind: fix
summary: "Surface partial lesson suggestions for questions in memory find and honor --include-partial on lesson searches."
---

Strict lesson results now place the standard result fields first. Date filters
and table filters that exclude observations no longer merge lessons.
Lesson-only searches reject agent, date and unrelated table filters with
`E_INVALID_INPUT`. Existing strict reads still name unavailable scopes.
For questions and lesson-only requests with `--include-partial`, a failed
memory store returns `E_BRAIN_SEARCH` so an incomplete search cannot pass
for a verified result. Ordinary full-text callers keep their existing retry.
When documents fill a truncated question page and hide a possible lesson,
the notice gives the CLI and MCP options to search lessons directly.
