---
id: t16251-same-second
tasks: [T16251]
kind: fix
summary: Two devices that give out the same number in the same second both keep their task
---

Two or three devices that made a task, a decision or a sticky note with the same number in the same second could stop applying each other's changes: the graph node named after that number had one identity on all of them. Each device now settles that by itself during `cleo cloud sync`: every row stays, each under its own number, and nodes that stand for the same thing become one.
