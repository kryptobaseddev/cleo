/**
 * The AgentMBX link state of a host signed in to Cleo Nexus (T15015), read
 * locally for `cleo cloud status` and `cleo doctor`: the AgentMBX account
 * (`cloud.account`) and the Nexus presence link. No Nexus request.
 *
 * Kept apart from `nexus-agentmbx-link.ts` on purpose: the doctor report runs
 * on the `admin.health` repair path, so this module imports only the
 * agentmbx adapter and never the Nexus client, device store or crypto
 * (gate 38 scope). "Signed in" here means the device store file exists;
 * `cleo cloud status`, which knows, passes `signedIn` itself.
 *
 * @task T15015
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CloudWarning } from '@cleocode/contracts';
import { NEXUS_DEFAULT_API_URL } from '@cleocode/contracts/nexus-account.js';
import { resolveNexusDevicePath } from '@cleocode/paths';
import {
  type MbxAccountState,
  type MbxRunner,
  readAgentMbxAccountState,
  readAgentMbxNexusStatus,
} from '../orchestrate/agentmbx.js';
import { getCleoHome } from '../paths.js';

/** The repair every skipped or failed AgentMBX link step names. */
export const AGENTMBX_LINK_FIX = 'cleo doctor --fix';

/** The `cleo cloud status` warning while a signed-in host's AgentMBX is not linked. */
export const W_AGENTMBX_NOT_LINKED = 'W_AGENTMBX_NOT_LINKED';

/** The last link attempt, under the CLEO home (written by `ensureAgentMbxLinked`). */
export const AGENTMBX_LINK_LAST_FILE = 'agentmbx-link-last.json';

/** The last link attempt as recorded: when, and why each step did not link. */
export interface AgentMbxLastAttempt {
  /** ISO time of the attempt. */
  at: string;
  /** Why the account step did not link; `null` when it did. */
  account: string | null;
  /** Why the presence step did not link; `null` when it did or was not tried. */
  presence: string | null;
}

/**
 * The last recorded link attempt. Read-only.
 *
 * @param file - The record; default `<cleoHome>/agentmbx-link-last.json`.
 * @returns The attempt, or `null` when none was recorded or it is unreadable.
 * @task T15015
 */
export function readAgentMbxLastAttempt(file?: string): AgentMbxLastAttempt | null {
  try {
    const raw: unknown = JSON.parse(
      readFileSync(file ?? join(getCleoHome(), AGENTMBX_LINK_LAST_FILE), 'utf8'),
    );
    if (raw === null || typeof raw !== 'object') return null;
    const rec = raw as Record<string, unknown>;
    const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
    const at = text(rec['at']);
    return at === null
      ? null
      : { at, account: text(rec['account']), presence: text(rec['presence']) };
  } catch {
    return null;
  }
}

/** What {@link readAgentMbxLinkStatus} found on a signed-in host with agentmbx. */
export interface AgentMbxLinkStatus {
  /** The Nexus API origin checked. */
  apiUrl: string;
  /** `cloud.account` of agentmbx, or `unknown` when it could not be read. */
  account: MbxAccountState | 'unknown';
  /** Whether agentmbx publishes presence to this origin, or `unknown`. */
  presence: 'linked' | 'unlinked' | 'unknown';
  /** The warning to show, with its repair; `null` when both are linked. */
  warning: CloudWarning | null;
  /** The last recorded attempt, so a reader sees why it did not link. */
  lastAttempt: AgentMbxLastAttempt | null;
}

/** Options for {@link readAgentMbxLinkStatus}. */
export interface AgentMbxLinkStatusOptions {
  /** API URL; default `$CLEO_NEXUS_API_URL`, else production. */
  apiUrl?: string;
  /** Whether this host is signed in; default: the device store file exists. */
  signedIn?: boolean;
  /** Device store file; default `<cleoHome>/nexus-device.json`. */
  deviceFile?: string;
  /** The agentmbx process runner (tests). */
  runner?: MbxRunner;
  /** The last-attempt record; default `<cleoHome>/agentmbx-link-last.json`. */
  lastAttemptFile?: string;
}

/**
 * The AgentMBX link state of this host. Read-only.
 *
 * @param opts - API URL, sign-in and runner overrides.
 * @returns The state, or `null` when there is nothing to link (not signed in,
 *   agentmbx not installed); never throws.
 * @task T15015
 */
export async function readAgentMbxLinkStatus(
  opts: AgentMbxLinkStatusOptions = {},
): Promise<AgentMbxLinkStatus | null> {
  try {
    const signedIn = opts.signedIn ?? existsSync(opts.deviceFile ?? resolveNexusDevicePath());
    if (!signedIn) return null;
    const apiUrl = new URL(
      opts.apiUrl ?? process.env['CLEO_NEXUS_API_URL'] ?? NEXUS_DEFAULT_API_URL,
    ).origin;
    const [account, nexus] = await Promise.all([
      readAgentMbxAccountState(opts.runner),
      readAgentMbxNexusStatus(opts.runner),
    ]);
    if (!account.ok && account.missing) return null;
    const accountState = account.ok ? account.value : 'unknown';
    const presence = nexus.ok
      ? nexus.value.linked && nexus.value.apiUrl === apiUrl
        ? 'linked'
        : 'unlinked'
      : 'unknown';
    if (accountState === 'linked' && presence === 'linked') {
      return { apiUrl, account: accountState, presence, warning: null, lastAttempt: null };
    }
    const parts = [
      accountState === 'linked' ? null : `account ${accountState}`,
      presence === 'linked' ? null : `Nexus presence ${presence}`,
    ].filter((p): p is string => p !== null);
    const last = readAgentMbxLastAttempt(opts.lastAttemptFile);
    const why = last ? [last.account, last.presence].filter((x): x is string => x !== null) : [];
    const lastLine = last && why.length > 0 ? ` Last attempt ${last.at}: ${why.join('; ')}.` : '';
    return {
      apiUrl,
      account: accountState,
      presence,
      warning: {
        code: W_AGENTMBX_NOT_LINKED,
        message: `AgentMBX on this host is not linked to the Cleo Nexus account at ${apiUrl} (${parts.join(', ')}); its agents do not show in the hub.${lastLine} Repair: ${AGENTMBX_LINK_FIX}`,
      },
      lastAttempt: last,
    };
  } catch {
    return null;
  }
}
