/**
 * CLI office command group — who owns what at every scope (T15167).
 *
 *   cleo office list [--kind <k>] [--project <id>]   — every office and its holder
 *   cleo office show <scope>                         — one office with its history
 *
 * Scopes: `orchestrator`, `project`, `project:<id>`, `saga:<T#>`,
 * `epic:<T#>`, `task:<T#>`, `reviewer-seat:<seat>`, `deputy:<seat>`.
 * Read-only. `list` reports every office row plus every known scope without
 * one (the orchestrator, every Nexus-registered project, and the current
 * project's open sagas and epics) as `unassigned`; `gaps` names any scope
 * source it could not read. An office with no holder and no open offer is held
 * by the caretaker.
 *
 * @task T15167
 * @epic T15150
 */

import { defineCommand, showUsage } from '../lib/define-cli-command.js';
import { cliOutput } from '../renderers/index.js';

/** cleo office list — every office: scope, state, holder, designee, expiry, duty. */
const listCommand = defineCommand({
  meta: { name: 'list', description: 'List every office with its holder, state and duty' },
  args: {
    kind: {
      type: 'string',
      description: 'Only this scope kind: project|saga|epic|task|reviewer-seat|deputy|orchestrator',
    },
    project: { type: 'string', description: 'Only offices of this project id' },
  },
  async run({ args }) {
    const office = await import('@cleocode/core/agents/office.js');
    const { resolveProjectRoot } = await import('@cleocode/core/store/file-utils');
    const kind = args.kind ? office.parseOfficeScopeKind(String(args.kind)) : undefined;
    const root = resolveProjectRoot();
    const known = await office.listKnownOfficeScopes(
      root,
      await office.currentOfficeProjectId(root),
    );
    const db = await office.openOfficeStore();
    const result = office.listOffices(
      db,
      { kind, projectId: args.project as string | undefined },
      new Date(),
      known,
    );
    cliOutput(result, { command: 'office list', operation: 'office.list' });
  },
});

/** cleo office show <scope> — one office and its history. */
const showCommand = defineCommand({
  meta: {
    name: 'show',
    description: 'Show who holds one office, its designation, duty and history',
  },
  args: {
    scope: {
      type: 'positional',
      description:
        'orchestrator | project[:<id>] | saga|epic|task:<T#> | reviewer-seat|deputy:<seat>',
      required: true,
    },
  },
  async run({ args }) {
    const office = await import('@cleocode/core/agents/office.js');
    const { resolveProjectRoot } = await import('@cleocode/core/store/file-utils');
    const scope = office.parseOfficeScope(
      String(args.scope),
      await office.currentOfficeProjectId(resolveProjectRoot()),
    );
    const result = office.showOffice(await office.openOfficeStore(), scope);
    cliOutput(result, { command: 'office show', operation: 'office.show' });
  },
});

/** `cleo office` command group. */
export const officeCommand = defineCommand({
  meta: { name: 'office', description: 'Show who owns what: offices at every scope (read-only)' },
  subCommands: {
    list: listCommand,
    ls: listCommand,
    show: showCommand,
  },
  async run({ cmd, rawArgs }) {
    const firstArg = rawArgs?.find((a) => !a.startsWith('-'));
    if (firstArg && cmd.subCommands && firstArg in cmd.subCommands) return;
    await showUsage(cmd);
  },
});
