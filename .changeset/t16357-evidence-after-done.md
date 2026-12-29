---
id: t16357-evidence-after-done
tasks: [T16357]
kind: fix
summary: Sync no longer takes back evidence recorded again on a done task
---

When a device recorded evidence again on a task that was already done, sync
dropped that change when it came back from the stream, and the task returned to
its older evidence. A change made on the value it replaces is now taken. Two
devices that change the same evidence at once still end with one value. The
value that was not taken is now kept in the conflict itself, so
`cleo cloud conflicts resolve <id> --keep theirs` can bring it back, also for
tasks that were set back before. Use the same release on all devices of a
project: an older one still drops such a change.
