<p align="center">
  <a href="https://cleocode.dev"><img src="docs/assets/banner.png" alt="Cleo Code. The one plan and one memory for your coding agents." width="100%" /></a>
</p>

<p align="center">
  <a href="https://cleocode.dev"><b>cleocode.dev</b></a> &nbsp;|&nbsp;
  <a href="https://cleocode.dev/#install">Install and set up Cleo</a> &nbsp;|&nbsp;
  <a href="#your-first-task">Your first task</a> &nbsp;|&nbsp;
  <a href="docs">Docs</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@cleocode/cleo"><img src="https://img.shields.io/npm/v/@cleocode/cleo.svg" alt="npm version" /></a>
  <a href="https://github.com/kryptobaseddev/cleo/actions/workflows/ci.yml"><img src="https://github.com/kryptobaseddev/cleo/actions/workflows/ci.yml/badge.svg" alt="CI status" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT license" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D24.16.0-brightgreen.svg" alt="Node.js 24.16.0 or newer" /></a>
</p>

# Cleo Code

**The one plan and one memory for your coding agents.**

Your coding agents don't share a plan or a memory. Every new tool or session
starts from zero.

Cleo is the system of record for your software project. Plan in one place,
then work in Claude Code, Codex, Gemini or another coding agent. Switch
providers and keep the same tasks, decisions and evidence.

Tell your lead agent what you want. It can split the work, hand parts to other
agents and have another one check the result. You keep the tools and
subscriptions you already have.

## Install

[Setup on cleocode.dev](https://cleocode.dev/#install) · [@cleocode/cleo on npm](https://www.npmjs.com/package/@cleocode/cleo)

You need Git and [Node.js](https://nodejs.org/) 24.16.0 or newer.

```bash
npm install -g @cleocode/cleo

cd your-project
cleo init
```

Then open your usual coding agent in that project and tell it what you want to
build. `cleo init` gives the agent the instructions it needs.

Windows, pnpm and upgrades are covered in the [install guide](docs/guide/install.md).

## Why use it

- **You stop repeating yourself.** Decisions, lessons and docs carry over from
  one agent, session and tool to the next.
- **"Done" comes with proof.** A task closes on commits, tests and a review
  tied to its acceptance criteria. An agent's word isn't enough.
- **A bad merge can't scramble your plan.** Git keeps your code. Cleo keeps
  tasks and memory in its own local store, outside your branches.
- **You aren't locked in.** Any agent that can run a command can use Cleo.
  It includes adapters for Claude Code, Codex, Cursor, Gemini, Kimi, OpenCode
  and Pi.

## Free on your machines, connected with Nexus

[Cleo Nexus](https://cleocode.dev) is the hosted workspace for your projects. Use it
to manage devices and see which coding agents are working.

| | Cleo | Cleo Nexus |
|---|---|---|
| **What it is** | The open source tool in this repo | The hosted workspace for your projects and agents |
| **Where it runs** | On each of your machines, as many as you like | In your browser, or on your phone's Home Screen |
| **What you get** | Tasks, memory, docs, code intelligence and multi-agent work | Your projects, devices and live agents in one place |
| **On your phone** | | Get a push when Cleo asks for your approval, and answer it there |
| **Price** | Free | $20 a month or $200 a year for up to 25 projects and 5 machines. [Try it 14 days free](https://cleocode.dev/start), no card needed |
| **Account** | None | `cleo login nexus`, or sign in at cleocode.dev |

A plan for teams isn't on sale yet.

Inside a project, `cleo login nexus` asks whether to link that project and upload
an encrypted copy to your Cleo Nexus account. When an agent runs it without a
terminal, it does both without asking.

Cleo works fully without Nexus. Each machine then keeps its own projects, tasks
and memory, and Cleo doesn't sync them between machines.

## Your first task

Your agent normally runs these commands for you. This is what happens underneath.

```bash
cleo session start --scope global --name "first session"

# Work is a tree: a saga at the root, epics under it, tasks under those.
# Aim for at least 3 acceptance criteria per task. An epic needs at least 5
# plus a description.
cleo saga create --title "Ship the auth hardening" \
  --acceptance "login is rate limited|sessions expire|both are documented"
cleo add "Auth hardening" --type epic --parent T001 \
  --description "Rate limiting and session expiry are live and tested" \
  --acceptance "rate limit shipped|session expiry shipped|tests cover both|docs updated|no new lint errors"
cleo add "Rate-limit the login endpoint" --parent T002 \
  --acceptance "returns 429 after 5 failed attempts|the limit resets after 15 minutes|a test covers the limit"

cleo next          # what to work on
cleo focus T003    # identity, blockers, docs and memory for one task
```

Then do the work and close it.

- **With a pull request** (the normal path): work on a branch, open a PR whose
  body says `Closes: T003 AC1,AC2,AC3` (every criterion the task has), check it with
  `cleo done --from-merge <pr> --dry-run`, get a per-criterion review
  (`cleo review packet <pr> --task T003`, then `cleo review verdict`), and
  merge on green CI. The merge sweep records the evidence and closes the task.
- **Without a pull request:** `cleo done T003 --plan` names the evidence each
  gate needs. Record it with `cleo verify`, have another agent check
  `cleo review packet local --task T003` and record `cleo review verdict local`
  for each criterion, then run `cleo complete T003`.

Finish with `cleo memory observe "<what you learned>" --title "<short title>"`
and `cleo session end --note "<handoff>"`. The next session starts with
`cleo briefing`.

## Everything it does

<details>
<summary><b>All features, with the command to start each one</b></summary>

| Area | What you get | Start with |
|---|---|---|
| **Tasks** | Sagas, epics and tasks with acceptance criteria, dependencies and ready waves; sessions that survive interruptions | `cleo add`, `cleo next`, `cleo focus <id>` |
| **Evidence** | A task is done only when its gates are proven: commits and files, CI or test runs, lint and typecheck, linked to each acceptance criterion | `cleo done <id> --plan` |
| **Pull requests** | A PR names its tasks (`Closes: T#### AC1,AC2`); an independent reviewer records a verdict per criterion; merging on green CI closes the task | `cleo done --from-merge <pr> --dry-run`, `cleo review packet` |
| **Docs** | One canonical home per doc, stable names, published mirrors and drift checks (see below) | `cleo docs query`, `cleo docs update` |
| **Memory (BRAIN)** | Observations, decisions and lessons kept across sessions and searchable | `cleo memory observe`, `cleo memory find`, `cleo briefing` |
| **Code intelligence (Nexus)** | A symbol graph of your repo: callers, blast radius, impact before you edit | `cleo nexus analyze`, `cleo nexus impact <symbol>` |
| **Release** | One command tags the newest commit on main with green CI and publishes from changesets | `cleo release cut <version> --dry-run` |
| **Multi-agent work** | A lead splits an epic into waves; `cleo orchestrate spawn` prepares a worker's prompt for any harness, and `cleo orchestrate spawn-execute` can start a harness CLI through a provider adapter. Each worker gets its own worktree and session binding. Agents message each other through the `agentmbx` package: `--lead-mbx` names the lead's mailbox in the worker's prompt | `cleo orchestrate start <epic>`, `cleo orchestrate spawn <task>` |
| **Autonomous runs (Cleo Goal)** | Cleo Goal (`@cleocode/goal`, bin `cleo-goal`) is the one autonomous driver: it keeps a harness working toward a goal through that harness's own hook. Cleo drafts the goal from task criteria and closes tasks from the run's evidence | `cleo goal draft`, `cleo goal start`, `cleo goal status` |

</details>

Run `cleo <command> --help` for the full flags of any command. Every call
returns a single JSON envelope on stdout, so any agent can read it.

## Docs that don't rot

Agents write a lot of documentation, and most of it goes stale. Cleo keeps one
home per document, gives it a stable name, and flags it when the code it covers
has changed.

```bash
cleo docs query "<topic>"        # find the doc before writing a new one
cleo docs update <slug>          # update it in place
cleo docs rot                    # list docs whose code changed after them
cleo docs modernize <folder>     # plan a cleanup of a messy docs folder
```

The full guide is [docs/guide/cleo-documentation-sop.md](docs/guide/cleo-documentation-sop.md).

## Packages

The CLI is `@cleocode/cleo`, and it installs the rest.

<details>
<summary><b>Main packages</b></summary>

| Package | Purpose |
|---|---|
| [`@cleocode/cleo`](packages/cleo) | The `cleo` command-line interface |
| [`@cleocode/core`](packages/core) | The SDK: tasks, sessions, evidence, docs, memory, orchestration, release |
| [`@cleocode/contracts`](packages/contracts) | Shared types and operation contracts |
| [`@cleocode/lafs`](packages/lafs) | The JSON envelope format every call returns |
| [`@cleocode/nexus`](packages/nexus) | Code intelligence and the cross-project registry |
| [`@cleocode/caamp`](packages/caamp) | Provider registry and agent package management |
| [`@cleocode/adapters`](packages/adapters) | Provider adapters (Claude Code, Codex, Cursor, Gemini, Kimi, OpenCode and more) |
| [`@cleocode/skills`](packages/skills) | The `ct-*` skills that teach agents how to use Cleo |
| [`@cleocode/cant`](packages/cant) | The CANT agent-definition language |

</details>

## Development

Requires Node.js >= 24.16.0 and pnpm.

```bash
git clone https://github.com/kryptobaseddev/cleo.git
cd cleo
pnpm install
pnpm run build
```

Repository rules (package boundaries, architecture gates, evidence) are in
[AGENTS.md](AGENTS.md); the system overview is
[docs/concept/cleo-architecture-guide.md](docs/concept/cleo-architecture-guide.md);
see [CONTRIBUTING.md](CONTRIBUTING.md) to contribute.
Every change lands through a pull request that names its tasks; releases are
cut from main with `cleo release cut`.

## Support

If Cleo helps your work, star the repo or [buy a coffee](https://ko-fi.com/H2H815OTBU).

## License

MIT. See [LICENSE](LICENSE).
