---
id: council-runs-in-the-store
tasks: [T16893, T16881, T15245]
kind: feat
summary: a council run is kept in the document store (new kind `council-run`), not in a folder under .cleo
---

- **New document kind `council-run`.** `council-run-<id>` holds the record (question,
  recommendation, gates, convergence, task, decision, time, tokens) and the verdict;
  `council-run-<id>-transcript` holds the rest. Find runs with
  `cleo docs list --type council-run` or `cleo docs query "<words>" --type council-run`.
- **`run_council.py finish`** builds the transcript from the phase files, checks it,
  stores both documents, reads them back and only then removes its temporary work
  folder. Without CLEO the verdict stays valid and the folder is kept.
- **`run_council.py import <folder>`** lists old run folders file by file; `--apply`
  stores them and leaves the originals.
- **The convergence check compares now.** It used a word overlap that real texts never
  reach. All ten pairs are answered, and three advisors on one subject reach the Chairman.
- **New lean agent `council-advisor`** for advisors, reviewers and the Chairman: read,
  search and write tools, no project instructions. `cleo init` and `cleo upgrade` install
  it for Claude Code.
- **Confidence is read correctly.** "medium, rises to high if ..." counted as high.
