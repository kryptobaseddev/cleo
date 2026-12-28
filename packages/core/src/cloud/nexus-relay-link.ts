/**
 * Tell Cleo Nexus which relay project this machine serves for a linked project (T16090).
 *
 * Nexus reads a project's live board through its relay project. `cleo cloud listen`
 * knows both names, so it sends the link when it starts:
 * `PUT /v1/projects/:projectId/relay-link` with this machine's device credential.
 * Nexus accepts it only when this device itself enrolled the host that serves the
 * relay project and holds a replica of the project. A device may set a missing
 * link but never change one. In every other case the person links it under Goals.
 *
 * @task T16090
 */

import { z } from 'zod';
import type { FetchLike } from './http.js';
import { Http, NexusError } from './http.js';
import { NexusDeviceStore, SealedNexusDevice } from './nexus-device.js';
import { readNexusProjectLinks } from './nexus-link.js';

/** Request timeout: the listener does not wait for this call. */
const TIMEOUT_MS = 10_000;

/** Answer of `PUT /v1/projects/:projectId/relay-link`. */
const relayLinkAnswer = z.object({ relaySlug: z.string().nullable() });

/** How {@link sendProjectRelayLink} ended. `reason` and `fix` are safe to log. */
export type ProjectRelayLinkOutcome =
  | { linked: true; projectId: string }
  | { linked: false; reason: string; fix: string };

/** Options for {@link sendProjectRelayLink}. */
export interface SendProjectRelayLinkOptions {
  /** The project folder whose Nexus link is used. */
  projectRoot: string;
  /** The Nexus API the listener serves. */
  apiUrl: string;
  /** The relay project this listener serves. */
  relaySlug: string;
  /** Stops the request when the listener stops. */
  signal?: AbortSignal;
  /** `fetch` override. */
  fetch?: FetchLike;
  /** Device store override. */
  deviceStore?: Pick<NexusDeviceStore, 'list'>;
}

/**
 * Set the relay project of this folder's Nexus project, once.
 *
 * @param opts - Folder, API, relay project and overrides.
 * @returns The outcome. Never throws: the listener serves with or without the link.
 */
export async function sendProjectRelayLink(
  opts: SendProjectRelayLinkOptions,
): Promise<ProjectRelayLinkOutcome> {
  const no = (reason: string, fix: string): ProjectRelayLinkOutcome => ({
    linked: false,
    reason,
    fix,
  });
  try {
    const origin = new URL(opts.apiUrl).origin;
    const link = readNexusProjectLinks(opts.projectRoot).links.find(
      (l) => new URL(l.apiUrl).origin === origin,
    );
    if (!link) return no('this folder is not linked to a Nexus project', 'run cleo project link');
    const device = (await (opts.deviceStore ?? new NexusDeviceStore()).list()).find(
      (d): d is SealedNexusDevice =>
        d instanceof SealedNexusDevice &&
        d.origin === origin &&
        (!link.nexusDeviceId || d.deviceId === link.nexusDeviceId),
    );
    const bearer = device?.currentBearer() ?? null;
    if (!device || bearer === null)
      return no('this machine is not signed in to Nexus', 'run cleo login nexus');
    const base = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const http = new Http({
      baseUrl: opts.apiUrl,
      token: bearer,
      deviceId: device.deviceId,
      maxAttempts: 2,
      fetch: (input, init) => {
        const timeout = AbortSignal.timeout(TIMEOUT_MS);
        const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
        return base(input, { ...init, signal });
      },
    });
    await http.request(
      'PUT',
      `/v1/projects/${encodeURIComponent(link.remoteProjectId)}/relay-link`,
      relayLinkAnswer,
      { relaySlug: opts.relaySlug },
    );
    return { linked: true, projectId: link.remoteProjectId };
  } catch (err) {
    const byHand = 'Open the project under Goals in Cleo Nexus and choose it there.';
    if (!(err instanceof NexusError)) return no('the link could not be sent', byHand);
    const fix = err.details?.['fix'];
    return no(`${err.code}: ${err.serverMessage}`, typeof fix === 'string' ? fix : byHand);
  }
}
