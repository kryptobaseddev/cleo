---
id: t15659-memory-find-partial-results
tasks: [T15659]
kind: breaking
summary: Unfiltered cleo memory find searches for patterns and learnings now return ranked hits in data.results and mark partial matches.
prs: [3519]
breaking: |-
  For --type pattern and --type learning, read data.results instead of data.patterns or data.learnings. Add --exact-only to keep the previous keys and full records. Searches with --pattern-type, --min-confidence or --actionable retain their existing output.
---
