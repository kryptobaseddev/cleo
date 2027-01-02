---
id: t16805-listen-relay-limit
tasks: [T16805]
kind: fix
summary: "cleo cloud listen answers the newest request first, drops requests nobody waits for, and keeps to the relay's limit"
---

After a 429 `cleo cloud listen` makes no relay call of any kind before the time the relay named has passed, and it makes its calls one after another. The pause has a random part and doubles while the relay still refuses, because other listeners may share the limit. It asks for a receiver's key once in ten minutes instead of before every reply. The newest request is handled first. A request older than five minutes, or older than one minute (or without a time) when it may write, is closed without running and without a reply: Cleo Nexus stops waiting after 15 seconds. A write is checked right before it starts. A finished answer is kept until it was delivered, so a failed reply never runs the tool a second time. The log says in one line (`listener.backlog`) how many requests wait, how many ran without their answer being delivered yet, and how many were dropped without running.
