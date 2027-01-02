---
id: t16783-startup-room
tasks: [T16783]
kind: perf
summary: "cleo doctor and cleo session end load 45 modules fewer at start"
---

The parser for the head of a skill file, with its YAML library, now loads only when a skill is read.
Before, every command that used the skills package loaded it at start.
