/**
 * Thin CLI glue for `cleo agents` (T14884): read flags, call
 * `@cleocode/core/cloud/nexus-agents.js`, emit the LAFS envelope (or one
 * human line). Errors go through `failNexus`, which carries `retryable` and
 * `fix`. No function here receives or prints a token.
 *
 * @task T14884
 */

import type { NexusAgentsTool } from '@cleocode/core/cloud/nexus-agents.js';
import {
  writeDeviceCodeApproved,
  writeDeviceCodeInterrupted,
  writeDeviceCodePending,
  writeDeviceCodePrompt,
} from './device-code-prompt.js';
import { emitNexusResult, failNexus, nexusApiUrlArg } from './nexus-account-cli.js';
import { terminalSafe } from './terminal-safe.js';

/** Parsed citty args. */
type Args = Readonly<Record<string, unknown>>;

/** A `cleo agents` subcommand. */
export type AgentsAction = 'list' | 'search' | 'status' | 'ping' | 'heartbeat';

/** A flag/argument error (exit 6), with retryable:false and a fix. */
function invalid(message: string, fix: string): Error {
  return Object.assign(new Error(message), { code: 'E_VALIDATION', fix, retryable: false });
}

const text = (args: Args, name: string): string | undefined => {
  const raw = args[name];
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined;
};

/** `name@host`, as Nexus takes it (short `<agent>@<handle>` or canonical). */
const ADDRESS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * The tool and arguments for one subcommand, validated.
 *
 * @param action - Subcommand.
 * @param args - Parsed args.
 * @returns Tool name and arguments.
 * @throws A validation error (exit 6) on a bad flag.
 */
export function agentsToolCall(
  action: AgentsAction,
  args: Args,
): { tool: NexusAgentsTool; args: Record<string, unknown> } {
  switch (action) {
    case 'list':
      return { tool: 'agents_list', args: args['online'] === true ? { online: true } : {} };
    case 'search': {
      const query = text(args, 'query');
      if (!query || query.length > 80) {
        throw invalid('search needs a query of 1-80 characters', 'cleo agents search <query>');
      }
      return { tool: 'agents_search', args: { query } };
    }
    case 'status':
    case 'ping': {
      const address = text(args, 'address');
      if (!address || !ADDRESS.test(address)) {
        throw invalid(
          `${action} needs an address <agent>@<handle> or <agent>@<host>`,
          `cleo agents ${action} <agent>@<handle> (see cleo agents list)`,
        );
      }
      return action === 'status'
        ? { tool: 'agent_status', args: { address } }
        : {
            tool: 'agent_ping',
            args: { to: address, ...(args['wake'] === true ? { wake: true } : {}) },
          };
    }
    case 'heartbeat': {
      const status = text(args, 'status') ?? 'online';
      if (!['online', 'busy', 'idle', 'away'].includes(status)) {
        throw invalid(`unknown --status '${status}'`, 'use --status online|busy|idle|away');
      }
      const note = text(args, 'note');
      if (note !== undefined && note.length > 140) {
        throw invalid(
          '--note is at most 140 characters',
          'shorten --note (IDs, PR links, gate status only)',
        );
      }
      const harness = text(args, 'harness');
      if (harness !== undefined && !/^[a-z0-9][a-z0-9._-]{0,31}$/.test(harness)) {
        throw invalid(`invalid --harness '${harness}'`, 'use e.g. --harness claude-code');
      }
      return {
        tool: 'agent_heartbeat',
        args: { status, ...(note ? { note } : {}), ...(harness ? { harness } : {}) },
      };
    }
  }
}

/** One human line for a result. */
export function agentsSummary(action: AgentsAction, data: Record<string, unknown>): string {
  const safe = (v: unknown): string => terminalSafe(typeof v === 'string' ? v : String(v ?? ''));
  if (action === 'list' || action === 'search') {
    const rows = Array.isArray(data['mailboxes']) ? data['mailboxes'] : [];
    if (rows.length === 0) return 'No agents found in your hub.';
    return rows
      .map((r) => {
        const e = (r ?? {}) as Record<string, unknown>;
        return `${safe(e['address'] ?? e['mailbox'])}  ${safe(e['status'])}  ${safe(e['harness'] ?? '-')}  ${safe(e['wake_mode'] ?? '')}`;
      })
      .join('\n');
  }
  if (action === 'status') {
    const a = (data['agent'] ?? {}) as Record<string, unknown>;
    return `${safe(a['address'])}: ${safe(a['status'])}, last seen ${safe(a['last_seen'] ?? 'never')}`;
  }
  if (action === 'ping') {
    return `${safe(data['to'])}: reachable ${safe(data['reachable'])}, online ${safe(data['online'])}${data['wake'] ? `, wake ${safe(data['wake'])}` : ''}${data['fix'] ? `. ${safe(data['fix'])}` : ''}`;
  }
  return `Heartbeat posted: ${safe(data['status'])} until ${safe(data['expires_at'])}.`;
}

/**
 * Run one `cleo agents` subcommand.
 *
 * @param action - Subcommand.
 * @param args - Parsed citty args.
 */
export async function runAgents(action: AgentsAction, args: Args): Promise<void> {
  const operation = `agents.${action}`;
  try {
    const call = agentsToolCall(action, args);
    const { callNexusAgentsTool } = await import('@cleocode/core/cloud/nexus-agents.js');
    const apiUrl = nexusApiUrlArg(args);
    const data = await callNexusAgentsTool(call.tool, call.args, apiUrl ? { apiUrl } : {});
    emitNexusResult(data, agentsSummary(action, data), `agents ${action}`, operation);
  } catch (err) {
    failNexus(err, operation);
  }
}

/**
 * Run `cleo agents login`: the RFC 8628 device grant for a Nexus harness
 * token. The code and link go to stderr; stdout carries one secret-free
 * envelope (label, scope, expiry, store path), never a token.
 *
 * @param args - Parsed citty args (`--label`, `--api-url`).
 */
export async function runAgentsLogin(args: Args): Promise<void> {
  const operation = 'agents.login';
  let prompted = false;
  try {
    const { loginNexusHarness } = await import('@cleocode/core/cloud/nexus-harness-token.js');
    const apiUrl = nexusApiUrlArg(args);
    const label = text(args, 'label');
    const result = await loginNexusHarness({
      ...(apiUrl ? { apiUrl } : {}),
      ...(label ? { label } : {}),
      onCode: (code) => {
        prompted = true;
        writeDeviceCodePrompt(code, 'Cleo Nexus');
        process.stderr.write(
          `  On the page, choose the agent label: ${terminalSafe(code.label)}\n\n`,
        );
      },
      onPending: writeDeviceCodePending,
    });
    writeDeviceCodeApproved('Cleo Nexus');
    emitNexusResult(
      result,
      `Signed in as agent ${result.label} (${result.scope}); token stored in ${result.location}.`,
      'agents login',
      operation,
    );
  } catch (err) {
    if (prompted) writeDeviceCodeInterrupted();
    failNexus(err, operation);
  }
}
