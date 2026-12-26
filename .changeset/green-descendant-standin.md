---
id: green-descendant-standin
tasks: [T14893]
kind: fix
summary: A cancelled main CI run no longer blocks an earlier green main run that contains the merge commit from standing in
---

Main ci.yml runs are cancelled by later merges, so a merge commit's own run is cancelled and the current-head stand-in refused whenever a commit stepped past on the way to an earlier green run had itself been cancelled and later commits changed code. A cancelled or skipped run decided nothing and cannot go red, so the walk now continues past it to an earlier green descendant of the merge commit. A commit whose run has not started, is pending or failed still blocks, and with no green descendant the task keeps waiting.
