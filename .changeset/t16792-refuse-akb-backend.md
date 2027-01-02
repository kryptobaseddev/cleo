---
id: t16792-refuse-akb-backend
tasks: [T16792]
kind: fix
summary: An installed CLEO refuses brain.backend akb and says why, instead of accepting a setting that nothing in it uses
---

The AKB memory pilot runs only from a source checkout, because the published package leaves its engine file out. `cleo config set brain.backend akb` was accepted there all the same, and SQLite went on answering without a word. It now fails with `E_MEMORY_BACKEND_UNAVAILABLE` (exit 6), says why and stores nothing, in the project and in the global config; `config.set` over MCP and the gateway answers with the same code. A config that already says `akb` counts as `sqlite` and breaks no command: `cleo config show` names every config file in the asked scope that says `akb` in a warning, with the reason and the command that puts it back. A source checkout accepts `akb` as before.
