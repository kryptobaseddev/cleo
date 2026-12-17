# CLEO plugin for Orca

CLEO inside [Orca](https://github.com/stablyai/orca): a right-sidebar panel (**CLEO**) with four
tabs, a status bar item that shows the current task of the focused workspace, four palette
commands, and two MCP servers for the agents Orca runs. Version 0.2.0, Orca `>=1.4.276`.

Version 0.1 (T14462, spec `cleo-orca-integration`, owner decision D11242) only read. Version 0.2
(epic T14451) follows the focused workspace, runs task actions through the `cleo` CLI, launches
and resumes agents in existing workspaces, and shows a portfolio of every CLEO project. It still
reads CLEO only through the `cleo` CLI's LAFS envelopes, never opens `.cleo/*.db`, and never
creates a workspace, worktree or checkout.

## Features

| Feature | What you see | What it runs |
|---|---|---|
| Follow focus | The panel reads the workspace focused in Orca and switches when focus moves. The **Follow the focused workspace** switch turns it off; picking a workspace by hand also turns it off. | `workspace.changed` event, `workspace.readContext`, `workspace.list` |
| Tasks tab | The project summary (open, active, blocked, done; current task), the epic and task tree, and the open task's acceptance, evidence gates and claim | `cleo dash`, `cleo list`, `cleo show` |
| Task actions | **Start**, **Add note**, **Block** (with a reason) and **Complete** on the open task. Complete and Block ask for confirmation first; Start and Add note run at once. | `cleo start`, `cleo update --notes`, `cleo update --status blocked --blocked-by`, `cleo complete` |
| Waves tab | The dependency waves of the open epic (or of the open task's parent), with each task's status, readiness and blockers | `cleo deps waves <epicId>` |
| Portfolio tab | Every CLEO project registered on this machine with its open, active, blocked and done counts, joined to Orca's projects by folder. Selecting a row opens its workspace in Orca. | `cleo nexus projects status --device current --json`, `cleo dash` per project, `project.list`, `workspace.open` |
| Agents tab | The agents running in the workspace, and its past agent sessions; pressing a past session resumes it | `agents.list`, `agent.listSessions`, `agent.resume`, `agent.status.changed` event |
| Launch agent on task | On the Tasks tab: pick an agent, confirm, and Orca starts it in the current workspace with a prompt naming the task and `CLEO_TASK_ID` in its environment | `agent.launch`, `agent.launch.before` hook |
| Status bar | `T1234 Title` of the focused project's current task (warning tone when it is blocked), counts in the tooltip; click to refresh | `statusBar.update` |
| Status notifications | A desktop notification when a task the poll sees changes status between polls (at most three, then a summary line) | `notifications.show` |
| Commands | **CLEO: Refresh**, **CLEO: Open Portfolio**, **CLEO: Start Focused Task**, **CLEO: Complete Focused Task** (run it twice within 10 seconds to confirm) | as above |
| Settings | **CLEO executable** (`cleoPath`) and **Poll interval (seconds)** (`pollSeconds`, 10 to 600, default 30) | `settings.get`, `settings.onDidChange` |
| MCP servers | `mbx` (stdio, `agentmbx mcp`) and `cleo-nexus` (`https://api.cleocode.dev/mcp`, OAuth) offered to Orca's agents | `contributes.mcpServers` |

"The focused task" of the two commands is the task the panel last opened in the focused
workspace, else CLEO's current task there (`taskWork.task` of `cleo dash`).

## Access it asks for, and why

Each capability is asked for because a feature above calls a host method that needs it; none is
asked for in advance.

| Access | Needed by | Why |
|---|---|---|
| Execution profile `trusted-worker` | everything | The worker is a Node process that starts `cleo`. Orca describes this as running its own code on the Orca host with your user account's access. It is not a sandbox: trust it as you trust the `cleo` CLI and this repository. Hooks also require it. |
| `workspace:read` | follow focus, Tasks, Portfolio | `workspace.list` (ids, hosts, paths), `workspace.readContext` (the focused workspace's id since host API 1.7), `project.list` (Orca's projects, to join the portfolio), the `workspace.changed` event |
| `workspace:write` | Portfolio | `workspace.open`: selecting a portfolio row shows its workspace, as clicking it in the sidebar does. It creates nothing. |
| `agent:read` | Agents | `agents.list` (with `workspaceId`, host API 1.10) and the `agent.status.changed` event |
| `history:read` | Agents | `agent.listSessions`: past sessions of the workspace, to resume one |
| `agent:launch` | launch agent on task, resume | `agent.launch` and `agent.resume`, always with an existing workspace id. The plugin never calls `workspace.create`. |
| `notifications:show` | status notifications | `notifications.show` |
| `settings:own` | settings | reads the two settings above and reloads them when they change |

Needing no capability: `statusBar.update` (the plugin's own status bar item), `panels.post` and
`commands.register`. The `agent.launch.before` hook needs `trusted-worker` and `main` only.

Not asked for: storage, secrets, terminal read or send, workspace create, appearance, automation.

### Why a hook for `CLEO_TASK_ID`

`agent.launch` takes only a workspace id, an agent and a prompt: there is no way to pass the
launched agent an environment variable. The `agent.launch.before` hook can add `env` with
`next`. So **Launch agent on task** records "this agent, this task" for 15 seconds, calls
`agent.launch`, and the hook adds `CLEO_TASK_ID=<task>` to the next launch of that agent. Every
other launch passes through untouched (the hook returns without calling `next`). The prompt
names the task as well, so an agent that ignores the environment still knows it.

### Engines floor `>=1.4.276`

The floor is the newest "since" of any field the manifest uses: `mcpServers` (1.4.276).
`statusBarItems` and `hooks` arrived in 1.4.248, `settings` in 1.4.246, `history:read` in 1.4.259
and host API 1.10 (`agents.list` by `workspaceId`) in 1.4.260. Status bar `alignment` (1.4.300)
is not used. On an older Orca the plugin does not load; there is no runtime fallback.

## What it runs

The panel never talks to CLEO. It asks the worker, and the worker starts one `cleo` process per
call, without a shell, from a fixed set of commands:

| Call | Command | Kind |
|---|---|---|
| Epics of the workspace | `cleo list --type epic [--status <status>] --limit 50 --offset <n>` | read |
| Children of a task | `cleo list --parent <id> --limit 50 --offset <n>` | read |
| One task | `cleo show <id> --full` | read |
| Project summary, status bar, poll | `cleo dash --blocked-limit 20 --no-hygiene` | read |
| Waves of an epic | `cleo deps waves <epicId>` | read |
| Registered projects | `cleo nexus projects status --device current --limit 100 --json` (run in your home folder) | read |
| Start | `cleo start <id>` | write |
| Complete | `cleo complete <id>` | write |
| Block | `cleo update <id> --status blocked --blocked-by=<reason>` | write |
| Add note | `cleo update <id> --notes=<text>` | write |

Every call is bounded: 20 seconds, 4 MiB of output. Reads stop when the panel cancels or closes;
writes do not (a write is never killed halfway), but still stop at the deadline. Stdout must be
exactly one LAFS envelope; the envelope, not the exit code, decides success. Task ids are checked
before they reach the command line; note and reason text is trimmed, 1 to 2000 characters, no
NUL, and passed as `--flag=<text>` so it can never be read as another flag. Complete re-checks
CLEO's own evidence gates: if they are not met, CLEO refuses and the panel shows its message.

Reads go through a cache in the worker (5 seconds, per folder and command, shared between
identical reads in flight). A write, a refresh, or a settings change drops it.

Each call runs in the workspace's folder with the worker's environment minus every `CLEO_*`
variable except `CLEO_HOME`. `CLEO_ROOT`, `CLEO_PROJECT_ROOT` and `CLEO_DIR` would otherwise
replace the folder as the project `cleo` reads; `CLEO_SESSION_ID`, `CLEO_AGENT_ID` and
`CLEO_AGENT_ROLE` would make the plugin act as an agent.

## Choosing a workspace

- With **Follow** on (the default), the panel reads the focused workspace when Orca names exactly
  one local workspace for it. Otherwise it says why and keeps the workspace chosen below.
- The choice is stored as Orca's workspace id plus the host and path it named. Before every call
  the worker asks Orca for the list again and refuses when the id is gone, names two workspaces,
  or now points at another host or path. The path always comes from Orca's list, never from the
  panel.
- Only a workspace on this machine can be read (Orca host `local`, or a folder with no host).
  Remote workspaces are listed, greyed out, and never used as a local path.

## What it stores

In Orca's per-plugin panel state: the chosen workspace (id, host, path), whether to follow focus,
the epic status filter, which task is open and which tab is shown. In memory in the worker: the
read cache, the last status of each task the poll saw (for notifications) and pending launch
claims. Tasks are read again from CLEO on refresh. There is no second task store.

## Loading it (owner decision)

Orca refuses to load a plugin that runs code until its owner approves the exact access. That
approval is the owner's step; nothing in this repository performs it. Version 0.2 asks for more
access than 0.1, so a 0.1 approval does not carry over.

```sh
orca plugin validate packages/adapters/orca-plugin --json   # offline manifest check
orca plugin inspect  packages/adapters/orca-plugin --json   # contributions, access, content hash
orca plugin dev load packages/adapters/orca-plugin --json   # exits 3 and prints the approval fingerprint
orca plugin dev load packages/adapters/orca-plugin --approve <fingerprint> --json
orca plugin open local.cleo --panel tasks
```

The MCP servers are offered to Orca's agents under the plugin's name; Orca renames one whose name
collides with a server you already have. `mbx` needs `agentmbx` on the `PATH` Orca started with.
`cleo-nexus` signs in with OAuth the first time an agent uses it.

## Packaging

The plugin is this folder: `orca-plugin.json`, `src/`, this README. Orca loads the `.ts` and
`.tsx` files as written, so there is no build step, no bundle and no `node_modules`; that is also
why the folder imports nothing from the CLEO workspace packages and checks every envelope itself.
`.orca/` holds typings Orca generates for your installed version and is not committed.

It lives in `packages/adapters` because it is host integration for one agent environment, and it
is not part of the `@cleocode/adapters` npm package.

| File | Role |
|---|---|
| `src/worker.ts` | Binds everything to Orca's worker API: handlers, events, hook, commands, poll loop |
| `src/cleo-cli.ts` | The bounded `cleo` runner and every argv builder |
| `src/read-cache.ts` | The worker's read cache |
| `src/settings.ts` | Setting validation |
| `src/workspaces.ts`, `src/handlers.ts` | Workspace policy and the read handlers |
| `src/actions.ts` | Task actions |
| `src/portfolio.ts` | Portfolio join and counts |
| `src/agents.ts` | Agents, resume, launch, and the launch claim behind `CLEO_TASK_ID` |
| `src/focus.ts` | Focus watcher, status bar text, status-change notifications, command confirmation |
| `src/views.ts` | Envelope to view mapping |
| `src/panel.tsx`, `src/panel-state.ts`, `src/panel-views.ts` | The panel: `panel.tsx` draws, the other two decide what is read and which answer may be drawn |
| `src/protocol.ts` | Types shared by worker and panel |

## Working on it

```sh
pnpm exec tsc -b packages/adapters/orca-plugin             # type-checks every file; also part of the root `tsc -b`
pnpm biome check packages/adapters/orca-plugin/src         # lint and format, as CI runs it
pnpm exec vitest run packages/adapters/src/__tests__/orca-plugin.test.ts packages/adapters/src/__tests__/orca-plugin-actions.test.ts packages/adapters/src/__tests__/orca-plugin-panel.test.ts
orca plugin validate packages/adapters/orca-plugin --json
orca plugin check packages/adapters/orca-plugin --json     # renders every scenario in src/panel.check.ts
```

CI has no Orca, so the plugin is built to be checked without it:

- **Types.** `tsconfig.json` type-checks against `packages/adapters/orca-types/`, a committed
  snapshot of Orca's plugin typings at host API 1.10. CI's Type Check runs it through the root
  `tsc -b`. Refresh the snapshot as that folder's README describes.
- **Lint.** `biome.json` includes `packages/adapters/orca-plugin/src`, `.ts` and `.tsx`.
- **Tests.** Three vitest files in `packages/adapters/src/__tests__/`, which CI runs:
  - `orca-plugin.test.ts`: the CLI runner against real subprocesses, the workspace policy, the
    envelope mapping, the manifest and the read handlers.
  - `orca-plugin-actions.test.ts`: the write and summary argv, the read cache, settings, follow
    focus, task actions, portfolio, agents and the launch claim, the focus watcher behind the
    status bar and notifications, and command confirmation.
  - `orca-plugin-panel.test.ts`: the panel state (follow focus, confirmed writes, tabs), and the
    real `worker.ts` and `panel.tsx` joined by a stand-in for Orca.
- **Rendering.** `orca plugin check` draws each scenario with Orca's real runtime. It is a local
  check: in CI the panel is drawn only against the bridge test's stand-in components.

## Known limits

- The commands cannot open a closed panel: **Open Portfolio** switches the open panel's tab.
- Portfolio counts run `cleo dash` in the first 30 projects with a checkout here, four at a time;
  the rest are listed without counts.
- Notifications cover the tasks `cleo dash` shows (current, blocked, high priority, recent
  completions), not every task.
- The launch claim matches by agent name: if you start the same agent yourself within 15
  seconds of a **Launch agent on task**, either launch can get the `CLEO_TASK_ID`.
- On Windows an npm-installed `cleo` is a `.cmd` shim, which cannot be started without a shell;
  set **CLEO executable** to the real binary.
- Remote workspaces are not read or written. That needs CLEO to run on the remote host.
