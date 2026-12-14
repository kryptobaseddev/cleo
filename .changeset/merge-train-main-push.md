---
id: merge-train-main-push
tasks: [T14826]
kind: fix
summary: cleo merge train judges main by its push checks, treats a skipped required job as not applicable, and reports the newest main commit as pending instead of judging an older one
---

`cleo merge train` judged main's push runs with the checks required for pull requests, so the "PR checks" job, which is skipped on push, made a green main look red. Main is now judged with the checks pinned to push, a skipped required job on a main push run is not counted as red, and when the newest main commit's runs are still unfinished the train reports that commit as pending instead of falling back to an older completed run. The judged commit is always named.
