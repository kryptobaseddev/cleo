---
id: docs-viewer-serves-until-stopped
tasks: [T15156]
kind: fix
summary: "cleo docs viewer start and cleo docs serve keep serving until stopped instead of exiting about 3 s after start"
---

The docs viewer binds in the CLI process. Its handlers returned right after
binding, so the CLI tore down and its 3 s exit backstop killed the server
("event loop still alive 3000ms after teardown"). `cleo docs viewer start`,
`cleo docs serve` and an `open` that starts the viewer now stay in the
foreground until SIGTERM (`cleo docs viewer stop`) or SIGINT closes the
server and removes the pidfile; teardown and the backstop run after that, as
for every short command.
