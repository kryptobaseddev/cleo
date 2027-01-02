---
id: t16882-knowledge-comes-with-sign-in
tasks: [T16882]
kind: feat
summary: "After `cleo login nexus` on a new computer the knowledge about you is there, without any project."
---

The computer-wide store joined Cleo Nexus only after a project was linked. It now joins with the sign-in itself. The answer has `firstRun.personal`: `here`, `off` or `missing`; offline or refused, the sign-in still succeeds and a warning says what is missing and which command brings it. CI, a read-only device and `cloud.autoSync: false` change nothing.
