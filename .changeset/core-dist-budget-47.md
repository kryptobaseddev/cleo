---
id: core-dist-budget-47
tasks: [T14910]
kind: fix
summary: "core dist budget 47 MB: main measured 46.02 MB after the UTS #39 table, a legitimate 50 KB of growth; the .js.map files are the next shrink"
---

check-core-bundle-budget.mjs raised the core dist cap from 46 MB to 47 MB with the reason recorded in the file. Main was red at 46.02 MB (45.97 MB at the last green main). The growth is the generated confusables table and the review-verdict logic that reads it; no dev-only asset or duplicate ships in dist. The next real shrink, 13.8 MB of .js.map files that point at unshipped sources, is left for its own task.
