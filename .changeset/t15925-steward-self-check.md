---
id: t15925-steward-self-check
tasks: [T15925]
kind: feat
summary: "The scheduled cleo maintain checks CLEO's own integrity, restores its shipped files and reports the rest."
---

`cleo maintain` now looks for damage in CLEO itself before it visits the projects: its machine-wide schema and template files, the machine identity, the managed instructions, the global store, and once a week each registered project's store.

It repairs only files CLEO ships: a missing or older schema file and a missing template. A schema file from a newer CLEO is kept and reported. Each repair is backed up first, checked afterwards, and undone when it did not help or the pass was killed in it. After three failed tries it stops and only reports. Everything else is reported with the command that fixes it, in `cleo doctor` and in the briefing of the project it concerns.

`cleo maintain --dry-run` shows what it finds and would repair, and changes nothing.
