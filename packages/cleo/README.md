# Cleo Code · `@cleocode/cleo`

**The one plan and one memory for your coding agents.**

Your coding agents don't share a plan or a memory. Every new tool or session starts from zero.

Cleo is a provider-independent system of record for software projects. Set the plan in one place and give every coding agent the same tasks, decisions and evidence. Your agents keep working in the tools you choose.

[Install and set up Cleo](https://cleocode.dev/#install) · [npm](https://www.npmjs.com/package/@cleocode/cleo) · [Source code](https://github.com/kryptobaseddev/cleo)

## Install

```bash
npm install -g @cleocode/cleo
```

Requires Node.js >= 24.16.0. The package installs the `cleo` binary (and `ct`
as an alias) and pulls in `@cleocode/core`, the SDK it is built on.

## Quick start

```bash
cd your-project
cleo init
cleo session start --scope global --name "first session"
cleo saga create --title "Ship the auth hardening" --acceptance "login is rate limited|sessions expire"
cleo next
```

To see your projects and coding agents on the web and on your phone, run `cleo login nexus` and open [Cleo Nexus](https://cleocode.dev/overview). Inside a project it asks whether to link that project and upload an encrypted copy to your Cleo Nexus account. The local CLI works without an account.

## Finding commands

Use the built-in help to see commands for your installed version.

```bash
cleo <command> --help          # flags and usage for one command
cleo <command> <sub> --help    # for a sub-command, e.g. cleo docs update --help
```

Command output is JSON by default. `--field <json-pointer>` extracts one value,
`--output id|count|table|silent` changes the shape, and `--human` renders for
people.

## Programmatic use

Agents and tools can call the SDK directly instead of spawning the CLI; see
[`@cleocode/core`](https://www.npmjs.com/package/@cleocode/core).

## License

MIT. Third-party code bundled in this package keeps its own licence; the texts are in
`dist/THIRD-PARTY-LICENSES.txt` (the CLI) and `studio-dist/THIRD-PARTY-LICENSES.txt` (Studio).
