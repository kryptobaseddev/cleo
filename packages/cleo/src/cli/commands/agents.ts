/**
 * `cleo agents` — the Cleo Nexus hub agent directory (T14884): who is in your
 * hub, their presence, a reachability ping and your own heartbeat. Calls the
 * Nexus MCP tools (agents_list, agents_search, agent_status, agent_ping,
 * agent_heartbeat) with this machine's device credential (`cleo login nexus`).
 * Addresses: the short `<agent>@<handle>` or the canonical form; Nexus resolves
 * both. Not `cleo agent` (local agent registry).
 *
 * @module cli/commands/agents
 * @task T14884
 */

import { defineCommand } from '../lib/define-cli-command.js';
import { NEXUS_API_URL_ARG } from '../lib/nexus-account-cli.js';
import { runAgents } from '../lib/nexus-agents-cli.js';

const JSON_ARG = { type: 'boolean', description: 'Output as JSON envelope' } as const;

const listSubCommand = defineCommand({
  meta: {
    name: 'list',
    description:
      'Agents in your Nexus hub: address, harness, status, last_seen, online, wakeable, wake_mode.',
  },
  args: {
    online: { type: 'boolean', description: 'Only agents online now.' },
    'api-url': NEXUS_API_URL_ARG,
    json: JSON_ARG,
  },
  async run({ args }) {
    await runAgents('list', args as Record<string, unknown>);
  },
});

const searchSubCommand = defineCommand({
  meta: {
    name: 'search',
    description:
      'Search the hub directory: substring of agent label, address, harness, host or project.',
  },
  args: {
    query: { type: 'positional', description: 'Search text (1-80 chars).', required: true },
    'api-url': NEXUS_API_URL_ARG,
    json: JSON_ARG,
  },
  async run({ args }) {
    await runAgents('search', args as Record<string, unknown>);
  },
});

const statusSubCommand = defineCommand({
  meta: { name: 'status', description: 'Presence of one agent in your hub by address.' },
  args: {
    address: {
      type: 'positional',
      description: '<agent>@<handle> or canonical mailbox.',
      required: true,
    },
    'api-url': NEXUS_API_URL_ARG,
    json: JSON_ARG,
  },
  async run({ args }) {
    await runAgents('status', args as Record<string, unknown>);
  },
});

const pingSubCommand = defineCommand({
  meta: {
    name: 'ping',
    description:
      'Is an agent reachable now? Sends no mail. --wake also wakes an offline, wakeable agent (grant and 30 s cooldown apply).',
  },
  args: {
    address: {
      type: 'positional',
      description: '<agent>@<handle> or canonical mailbox.',
      required: true,
    },
    wake: { type: 'boolean', description: 'Wake the agent when offline and wakeable.' },
    'api-url': NEXUS_API_URL_ARG,
    json: JSON_ARG,
  },
  async run({ args }) {
    await runAgents('ping', args as Record<string, unknown>);
  },
});

const heartbeatSubCommand = defineCommand({
  meta: {
    name: 'heartbeat',
    description:
      'Post your presence to the hub (default online, valid 300 s). --note: at most 140 chars of metadata (IDs, PR links), never secrets or customer data.',
  },
  args: {
    status: { type: 'string', description: 'online | busy | idle | away (default online).' },
    note: { type: 'string', description: 'Short metadata note (<= 140 chars).' },
    harness: { type: 'string', description: 'Your harness, e.g. claude-code, codex.' },
    'api-url': NEXUS_API_URL_ARG,
    json: JSON_ARG,
  },
  async run({ args }) {
    await runAgents('heartbeat', args as Record<string, unknown>);
  },
});

/** `cleo agents` command group. */
export const agentsCommand = defineCommand({
  meta: {
    name: 'agents',
    description:
      'The Cleo Nexus hub agent directory: list, search, status, ping [--wake], heartbeat. Uses the device credential from `cleo login nexus`; addresses may be short <agent>@<handle>.',
  },
  subCommands: {
    list: listSubCommand,
    search: searchSubCommand,
    status: statusSubCommand,
    ping: pingSubCommand,
    heartbeat: heartbeatSubCommand,
  },
});
