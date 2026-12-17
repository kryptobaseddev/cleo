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

import { existsSync } from 'node:fs';
import type { CloudWarning } from '@cleocode/contracts';
import { NEXUS_DEFAULT_API_URL } from '@cleocode/contracts/nexus-account.js';
import { resolveNexusDevicePath } from '@cleocode/paths';
import {
  type MbxAccountState,
  type MbxRunner,
  readAgentMbxAccountState,
  readAgentMbxNexusStatus,
} from '../orchestrate/agentmbx.js';

/** The repair every skipped or failed AgentMBX link step names. */
export const AGENTMBX_LINK_FIX = 'cleo doctor --fix';

/** The `cleo cloud status` warning while a signed-in host's AgentMBX is not linked. */
export const W_AGENTMBX_NOT_LINKED = 'W_AGENTMBX_NOT_LINKED';

/** How often a `cleo` call may start the background link (one hour). */
export const AGENTMBX_LINK_REFRESH_INTERVAL_MS = 60 * 60 * 1000;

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
      return { apiUrl, account: accountState, presence, warning: null };
    }
    const parts = [
      accountState === 'linked' ? null : `account ${accountState}`,
      presence === 'linked' ? null : `Nexus presence ${presence}`,
    ].filter((p): p is string => p !== null);
    return {
      apiUrl,
      account: accountState,
      presence,
      warning: {
        code: W_AGENTMBX_NOT_LINKED,
        message: `AgentMBX on this host is not linked to the Cleo Nexus account at ${apiUrl} (${parts.join(', ')}); its agents do not show in the hub. Repair: ${AGENTMBX_LINK_FIX}`,
      },
    };
  } catch {
    return null;
  }
}
