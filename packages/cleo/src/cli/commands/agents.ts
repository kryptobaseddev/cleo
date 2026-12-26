/**
 * `cleo agents` — the Cleo Nexus hub agent directory (T14884): who is in your
 * hub, their presence, a reachability ping and your own heartbeat. Calls the
 * Nexus MCP tools (agents_list, agents_search, agent_status, agent_ping,
 * agent_heartbeat) with the OAuth harness token `cleo agents login` stores
 * (the Nexus mail and agent tools refuse the device credential).
 * Addresses: the short `<agent>@<handle>` or the canonical form; Nexus resolves
 * both. Not `cleo agent` (local agent registry).
 *
 * @module cli/commands/agents
 * @task T14884
 */

import { defineCommand } from '../lib/define-cli-command.js';
import { NEXUS_API_URL_ARG } from '../lib/nexus-account-cli.js';
import { runAgents, runAgentsLogin } from '../lib/nexus-agents-cli.js';

const JSON_ARG = { type: 'boolean', description: 'Output as JSON envelope' } as const;

const loginSubCommand = defineCommand({
  meta: {
    name: 'login',
    description:
      'Get the OAuth harness token the agent directory needs (RFC 8628 device grant): prints a link and code to approve on any device, then stores the token (0600) and refreshes it automatically. Scopes: nexus:read mbx:read mbx:send.',
  },
  args: {
    label: {
      type: 'string',
      description: 'Agent label to choose on the approval page (default cleo-<host>).',
    },
    'api-url': { ...NEXUS_API_URL_ARG, alias: 'api' },
    json: JSON_ARG,
  },
  async run({ args }) {
    await runAgentsLogin(args as Record<string, unknown>);
  },
});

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
      'The Cleo Nexus hub agent directory: login, list, search, status, ping [--wake], heartbeat. Run `cleo agents login` once for the harness token; addresses may be short <agent>@<handle>.',
  },
  subCommands: {
    login: loginSubCommand,
    list: listSubCommand,
    search: searchSubCommand,
    status: statusSubCommand,
    ping: pingSubCommand,
    heartbeat: heartbeatSubCommand,
  },
});
