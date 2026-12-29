---
id: t16357-evidence-after-done
tasks: [T16357]
kind: fix
summary: Sync no longer takes back evidence recorded again on a done task
---

Update every device of a project. While one device still runs an older release,
the evidence of a done task can differ between them until it is updated too.

When a device recorded evidence again on a task that was already done, sync
dropped that change when it came back from the stream, and the task returned to
its older evidence. A change made on the value it replaces is now taken. Two
devices that change the same evidence at once still end with one value, and the
conflict now keeps the value that was not taken, so
`cleo cloud conflicts resolve <id> --keep theirs` can bring it back.

Evidence an earlier release dropped comes back by itself: the first sync after
the update decides those changes again and names the tasks. Where the dropped
value is no longer on the device, for example after a cloud restore, it names
the task instead. `cleo briefing` shows both.
