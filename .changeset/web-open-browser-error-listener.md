---
id: web-open-browser-error-listener
tasks: [T14819]
kind: fix
summary: "cleo web start and open no longer crash when the browser opener is missing"
---

`openBrowser` spawns `xdg-open`, `open` or `cmd` inside a `try/catch`, but a missing
opener is reported as an `error` event on the child process, which `try/catch` cannot
catch; with no listener Node rethrew it and `cleo web` exited with an unhandled
`spawn xdg-open ENOENT` after the URL was already printed. The child now has an
`error` listener, so the URL stays on screen and the command ends normally.
Thanks to @ofri-peretz (#3070).
