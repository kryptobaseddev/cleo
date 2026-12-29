---
id: t16367-worker-final-result
tasks: [T16367]
kind: feat
summary: A worker stores one final result on its record before it exits, readable without mail
---

The record of a worker CLEO started kept only a status derived from the task. Its conclusion, blocker and proof existed only in mail or in the reply, and an Orca worker could store only a complete report. A worker now runs `cleo orchestrate worker-exit --report "<Return Format Contract block>"` as its last step. The first report is final; a report without proof is refused. A worker that ends without one gets a result derived from its task, marked `derived`. `cleo orchestrate status` shows it under `workers[].result`. With `orchestrate.leadWorker.v1` off only Orca workers have a record, so none of this applies to workers CLEO starts itself.
