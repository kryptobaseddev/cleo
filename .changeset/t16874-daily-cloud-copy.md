---
id: t16874-daily-cloud-copy
tasks: [T16874]
kind: feat
summary: "A project that syncs, and the system level, get a full copy in the cloud by themselves once a day."
---

Until now only `cleo cloud push` made a full copy after the first one, so its age had no limit. Now
an automatic sync that worked also makes one when the last is a day old and something changed. It
never runs beside a build, a test run or another heavy job, it never forces, and after a failure it
tries again an hour later. `cleo cloud status`, `cleo doctor` and the lead board show the date of the
last full copy; none at all, or a failed one, is a warning.
