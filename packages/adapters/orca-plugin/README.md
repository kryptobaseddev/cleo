# CLEO plugin for Orca

Open **CLEO** in Orca 1.4.309 or later. The home view follows the local
workspace by ID. Choosing a project or workspace pins it until you turn
**Follow Orca workspace** back on. Remote and ambiguous workspaces are blocked.
Opening the panel and changing focus read only Orca workspace metadata.

## Project navigation

- **Portfolio** searches registered projects. Selecting a local project opens its
  CLEO view and loads counts for that project alone. **Focus root workspace**
  separately asks Orca to switch to the unique local checkout matching the root
  path. Projects without a workspace are read-only. **Add project to Orca**
  imports a local project after rechecking its registry entry and path.
- **Sagas** opens a tree. Expand a Saga for its Epics, then Tasks and Subtasks.
  **All epics** and **All tasks** include work outside that tree. Enter an ID
  on the home view to jump to a work item. Inspect children, dependency waves,
  acceptance criteria, verification, worker claims and linked Docs there.
- **Agents** groups work by Orca workspace within the project. Branch links
  navigate to matching task IDs. Resume rechecks local history and branch.
- **BRAIN** searches project observations, decisions and lessons. **Docs**
  browses documents by query or task ID. Searches show up to 100 results.
- **Nexus** browses the indexed file tree, including scripts. Select a symbol
  to inspect source, callers, callees, impact and related work. The view shows
  index freshness and coverage. Reloading files reads the existing index.

Counts and agent history are snapshots. **Load counts** reads project stats
and readiness. The status bar shows the focused workspace snapshot until
focus changes. No timer polls CLEO. Agent events can run CLEO only when
**syncCards** is enabled. Notifications describe terminal activity.

## Actions and access

**Start**, **Add note**, **Block**, **Complete**, **Verify**, **Dispatch if ready**
and **Adopt worktree** request a new CLEO
terminal. Close the previous dispatch terminal before starting another action.
An opened terminal confirms only the launch request. Check its output for the
result. Block and Complete require confirmation. Completion checks evidence and
skips integration, but may prune a worktree that CLEO verifies is safe to remove.
The plugin never types into a running terminal. Dispatch requires an
Orca terminal context. Adoption is limited to a matching task branch.

**Sync card** updates the bound local Orca worktree's comment and status and
sets a PR when CLEO has one unambiguous implemented PR. Enabling **syncCards**
also applies these updates on agent transitions. This replaces existing
comments and statuses. Automatic sync defaults to off.

The worker reads CLEO JSON via an executable on PATH or an absolute **cleoPath**.
Terminal actions require a shell-safe path. Two CLI reads may run concurrently.
Refresh clears cached results. No database is opened by the plugin.

The plugin contributes only the local AgentMBX MCP server. The Nexus code map
uses the local CLI and works without remote sign-in.

### Optional remote Nexus

The remote MCP server is off by default. Orca 1.4.309 registers every server
in an enabled plugin's manifest. The separate `packages/adapters/orca-nexus`
plugin lets you opt in after signing in to CLEO Nexus in Orca. Install that
folder separately and use the CLEO Nexus MCP switch in Orca's plugin settings
to enable or disable it independently. Leave it disabled if sign-in fails.

### Agent launch

A launch hook can supply
a cached task ID and mailbox name for a bound worktree. It preserves existing
identities and never supplies a CLEO session. History, terminal, launch,
notification, agent, workspace and settings capabilities require Orca approval.
The worker runs with the local account's privileges.

## Loading it (owner decision)

Orca refuses to load a plugin that runs code until its owner approves the exact access. That
approval is the owner's step; nothing in this repository performs it.

```sh
orca plugin validate packages/adapters/orca-plugin --json   # offline manifest check
orca plugin inspect  packages/adapters/orca-plugin --json   # contributions, access, content hash
orca plugin dev load packages/adapters/orca-plugin --json   # exits 3 and prints the approval fingerprint
orca plugin dev load packages/adapters/orca-plugin --approve <fingerprint> --json
orca plugin open local.cleo --panel tasks
```

Approve only the fingerprint Orca prints for this folder. An approved development folder runs
later edits to its files without asking again, and new capabilities or commands need a new
approval. `orca plugin dev unload packages/adapters/orca-plugin` removes it.

## Packaging

The plugin is this folder: `orca-plugin.json`, `src/`, this README. Orca loads the `.ts` and
`.tsx` files as written, so there is no build step, no bundle and no `node_modules`; that is also
why the folder imports nothing from the CLEO workspace packages and checks every envelope itself.
`.orca/` holds typings Orca generates for your installed version and is not committed.

It lives in `packages/adapters` because it is host integration for one agent environment, and it
is not part of the `@cleocode/adapters` npm package. Loading it today means loading this folder
from a checkout. Publishing it to an Orca catalog is a separate owner decision.

## Developer checks

Type-check the plugin against the committed Orca 1.4.309 snapshot. Run the
two adapter Vitest files individually, then validate the manifest and render
the panel scenarios with Orca. Use a disposable plugin copy for the Orca test
entry so the host-only test runtime stays outside Vitest discovery.

```sh
p=packages/adapters/orca-plugin
cleo run --wait --class build -- pnpm exec tsc -p "$p"
for name in orca-plugin orca-plugin-panel; do
  cleo run --wait --class test -- pnpm --filter @cleocode/adapters exec vitest run "src/__tests__/$name.test.ts"
done
orca plugin validate "$p"
cleo run --wait --class test -- orca plugin check "$p"
node "$p/src/portfolio.check.ts"
scratch=$(mktemp -d)
cp -R "$p" "$scratch/cleo"
echo "import './src/agents.check.ts';" > "$scratch/cleo/entry.test.ts"
cleo run --wait --class test -- orca plugin test "$scratch/cleo"
```
