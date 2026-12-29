---
id: t16622-fresh-install-instructions
tasks: [T16622]
kind: fix
summary: cleo init gives every installed harness its instructions, and a harness without them is reported as missing
---

- npm skips install scripts by default, so a fresh install left Codex and other harnesses without CLEO's instructions. `cleo init` now writes the global instruction file of every installed harness that has none, with the text itself. It never changes an existing file.
- `cleo session start`, `cleo briefing`, `cleo doctor` and `cleo doctor global-delivery` report such a harness as missing, not current, and name the command that fixes it: `cleo doctor global-delivery --repair`.
