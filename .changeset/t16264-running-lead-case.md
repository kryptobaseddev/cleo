---
id: t16264-running-lead-case
tasks: [T16264]
kind: test
summary: 'Every full CI run now also upgrades the CLI under a lead and a helper that keep running, and checks that the lead updates, claims, saves a checkpoint and ends in its own session. v2026.12.20 locked such a lead out, and no check that started a fresh session or resumed a crashed one could show it.'
---
