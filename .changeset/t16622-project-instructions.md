---
id: t16622-project-instructions
tasks: [T16622]
kind: fix
summary: cleo init puts CLEO's instructions into the project's AGENTS.md as text, so Codex and other harnesses get them
---

- In a git project `cleo init` wrote only `@path` lines into `AGENTS.md`. Codex does not expand them, so on a new machine it got no CLEO instructions while `cleo session start` said "current". The managed block now holds the text itself, with no path of your machine and nothing from your own `~/.agents/AGENTS.md`. Your text outside the block is kept, and CLEO still writes nothing else into your home folder. Set `injection.delivery` to `reference` in `.cleo/config.json` to keep the `@path` lines.
- `cleo session start` and `cleo doctor` now say `missing` when an installed harness gets no instructions in the project, and warn when `AGENTS.md` is longer than Codex reads by default.
- New: `cleo init --update-docs` writes the instructions into an existing project and fails when a harness still gets none.
