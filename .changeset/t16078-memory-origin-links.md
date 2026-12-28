---
id: t16078-memory-origin-links
tasks: [T16078]
kind: fix
summary: a stored learning or pattern is linked to the calling session, its focused task and any task you name, and the reply says what was not linked
---

`cleo memory store` wrote the entry and nothing about where it came from. It now adds graph links to the calling session, that session's focused task and the `--linked-task` you name, so `cleo memory graph-neighbors` shows them. A merged duplicate gets its new origin too.

The reply carries `originLinks` with `linked` and `notLinked` (each with its reason). An unknown or malformed `--linked-task` is refused before anything is stored; it used to be accepted without a word. An unknown task id sent by another client in `examples` or `applicableTypes` is reported in `notLinked` and the entry is stored. A failed link never loses the entry. With `brain.autoCapture` off only named tasks are linked.

No session is credited with work that is not its own: `cleo memory import` links nothing, neither do background consolidation and extraction, and a server credits a client's learning, pattern or observation only to the session that client's connection names, never to the one the server was started from.

A source document can be named only by code that calls core (`linkedDoc`); the command line and the gateway do not offer it yet.
