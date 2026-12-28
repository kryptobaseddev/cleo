---
id: t16073-split-start-race
tasks: [T16073]
kind: test
summary: The slowest test file is split into eight, so a run limited to the CLI no longer waits for one 14 minute file
---

`start-race.test.ts` ran all its real-CLI cases in one file. The cases are unchanged and now live in
eight files that share `helpers/start-race.ts`.
