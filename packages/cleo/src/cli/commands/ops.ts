/**
 * CLI ops command — progressive disclosure for operations.
 *
 * Shows available CLEO operations filtered by disclosure tier. Tier 0 shows
 * basic operations, tier 1 adds memory/check, tier 2 shows everything.
 *
 * @task T4362
 * @task T487
 */

import { defineCommand } from 'citty';
import { dispatchFromCli } from '../../dispatch/adapters/cli.js';

/**
 * cleo ops — show available operations filtered to disclosure tier.
 *
 * Dispatches to `admin.help` via the query gateway.
 */
export const opsCommand = defineCommand({
  meta: {
    name: 'ops',
    description:
      'Show available operations filtered to disclosure tier; --tree returns the whole CLI, operation and MCP tool tree as JSON',
  },
  args: {
    tree: {
      type: 'boolean',
      description:
        'The whole tool tree in one JSON document: every CLI command and subcommand, every operation, its MCP tool name, and the gaps (schema cleo.tool-tree/v1)',
      default: false,
    },
    domain: {
      type: 'string',
      description: 'With --tree: keep only operations of this domain',
    },
    command: {
      type: 'string',
      description:
        "With --tree, select a root with its operations or a quoted path such as 'memory find' for just that subtree. Use --domain and --mcp-only with roots only.",
    },
    'mcp-only': {
      type: 'boolean',
      description: 'With --tree: keep only MCP-exposed operations (drops the CLI tree)',
      default: false,
    },
    detail: {
      type: 'string',
      description:
        'With --tree: full (default: descriptions, args, tiers, params, examples, CLI links; slice with --command or --domain), index (one-line descriptions and links) or names (paths, keys, MCP tool names only; slice it with --domain or --command)',
    },
    tier: {
      type: 'string',
      description: 'Disclosure tier: 0=basic (default), 1=+memory/check, 2=all',
      alias: 't',
      default: '0',
    },
  },
  async run({ args }) {
    if (args.tree === true) {
      await dispatchFromCli(
        'query',
        'admin',
        'tool-tree',
        {
          domain: args.domain,
          command: args.command,
          mcpOnly: args['mcp-only'] === true,
          detail: args.detail,
        },
        { command: 'ops' },
      );
      return;
    }
    const tier = Number.parseInt(args.tier, 10);
    await dispatchFromCli('query', 'admin', 'help', { tier }, { command: 'ops' });
  },
});
