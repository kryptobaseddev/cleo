---
id: t15966-opencode-2-plugin
tasks: [T15966]
kind: fix
summary: "The heavy-command plugin CLEO writes for OpenCode loads in OpenCode 2 as well as OpenCode 1."
---

OpenCode 2 refused `.opencode/plugins/cleo-heavy-command.js` with "Plugin must export a default definition", so tests and builds an OpenCode agent started did not go through `cleo run`. The generated file now carries the default definition that OpenCode 2 and OpenCode 1.3.4 and later read. OpenCode before 1.3.4 cannot load a file with that definition, so there CLEO writes the file without it; run `cleo upgrade` after updating such an OpenCode. `cleo upgrade` or `cleo doctor heavy-command-hook --fix` replaces the old file, and OpenCode picks it up without a restart.
