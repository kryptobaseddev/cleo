/**
 * `cleo cloud activity`: what this account's devices did on Cleo Nexus and
 * when (snapshots pushed or refused, leases taken, forced or released,
 * projects linked, devices enrolled or signed out), newest first.
 *
 * Reads E18 `GET /v1/account/activity` (the caller's own events) with the
 * device credential and names each device from the account's device list.
 * `--project` keeps the events whose target is that project or its stream.
 * Each item carries the server's `detail` and a one-line `note` of it, e.g.
 * which device a forced lease take took the lease from (T13105).
 *
 * @task T12951
 * @task T13105
 * @epic T12323
 */

import type { CloudActivityResult, NexusActivityDetail } from '@cleocode/contracts';
import { nexusActivityPageSchema, nexusCloudDevicePageSchema } from '@cleocode/contracts';
import type { z } from 'zod';
import { connectNexusCloud, type NexusCloudOptions, nexusQueryPath } from './nexus-cloud.js';

/** Largest page `GET /v1/account/activity` serves. */
export const NEXUS_ACTIVITY_PAGE_MAX = 200;

/** Fields a generic note shows, and the longest value it prints. */
const NOTE_FIELDS = 6;
const NOTE_VALUE_MAX = 80;

/** Never echoed from server-held text: controls, zero-width, separators and bidi characters. */
const UNPRINTABLE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;

/** A server-held value made safe and short enough to print on one line. */
function printable(value: string): string {
  const clean = value.replace(UNPRINTABLE, '');
  return clean.length > NOTE_VALUE_MAX ? `${clean.slice(0, NOTE_VALUE_MAX - 1)}...` : clean;
}

/**
 * One line for an event's detail: a forced lease take says whom it took the
 * lease from (device name when known, and replica); any other event lists
 * its scalar fields as `key=value`.
 *
 * @param action - The event's action, e.g. `lease.force_take`.
 * @param detail - The event's detail, as the server recorded it.
 * @param names - Device names by id.
 * @returns The note, or `null` when there is nothing to say.
 */
export function nexusActivityNote(
  action: string,
  detail: NexusActivityDetail | null,
  names: ReadonlyMap<string, string>,
): string | null {
  if (detail === null) return null;
  if (action === 'lease.force_take') {
    const from = typeof detail['from'] === 'string' ? detail['from'] : null;
    const deviceId = typeof detail['fromDeviceId'] === 'string' ? detail['fromDeviceId'] : null;
    const device = deviceId ? (names.get(deviceId) ?? deviceId) : null;
    return `taken by force from ${printable(device ?? 'another device')}${from ? ` (replica ${printable(from)})` : ''}`;
  }
  const fields = Object.entries(detail)
    .filter(([, v]) => v !== null)
    .slice(0, NOTE_FIELDS)
    .map(([k, v]) => {
      const shown = typeof v === 'object' ? '{...}' : String(v);
      return `${printable(k)}=${printable(shown)}`;
    });
  return fields.length > 0 ? fields.join(', ') : null;
}

/** Options of {@link nexusCloudActivity}. */
export interface NexusCloudActivityOptions extends NexusCloudOptions {
  /** Events to return (1..200, default 50). */
  limit?: number;
  /** Page before this event id (from a previous `nextBefore`). */
  before?: string;
  /** Keep only events about this server project id. */
  projectId?: string;
  /** Keep only events by this device id. */
  deviceId?: string;
  /** Pages to follow while filling `limit` under a filter; default 5. */
  maxPages?: number;
}

/**
 * List this account's recent cloud activity.
 *
 * @param opts - Paging, project filter and overrides.
 * @returns Events newest first, each with its device's name.
 */
export async function nexusCloudActivity(
  opts: NexusCloudActivityOptions = {},
): Promise<CloudActivityResult> {
  const conn = await connectNexusCloud(opts);
  // A limit that is not a number (NaN) falls back to the default (T13007).
  const requested =
    opts.limit !== undefined && Number.isFinite(opts.limit) ? Math.trunc(opts.limit) : 50;
  const limit = Math.min(Math.max(requested, 1), NEXUS_ACTIVITY_PAGE_MAX);
  const project = opts.projectId;
  const about = (target: string | null | undefined) =>
    project === undefined ||
    (typeof target === 'string' &&
      (target === `project:${project}` ||
        target.endsWith(`:${project}`) ||
        target.includes(project)));
  const wanted = (e: { target?: string | null; actorDeviceId?: string | null }) =>
    about(e.target) && (opts.deviceId === undefined || e.actorDeviceId === opts.deviceId);
  // Follow `nextBefore` until `limit` matching events are found, the server
  // has no more, or the page budget is spent.
  const events: Array<z.infer<typeof nexusActivityPageSchema>['events'][number]> = [];
  let before = opts.before;
  let nextBefore: string | null = null;
  for (let pageNo = 0; pageNo < (opts.maxPages ?? 5); pageNo++) {
    const page = await conn.get(
      nexusQueryPath('/v1/account/activity', { limit: String(NEXUS_ACTIVITY_PAGE_MAX), before }),
      nexusActivityPageSchema,
    );
    for (const e of page.events) {
      if (events.length < limit && wanted(e)) events.push(e);
    }
    nextBefore =
      page.nextBefore === null || page.nextBefore === undefined ? null : String(page.nextBefore);
    if (events.length >= limit || nextBefore === null) break;
    before = nextBefore;
  }
  // Stopped inside a page: the next page starts after the last event returned.
  const last = events.at(-1);
  if (events.length >= limit && last !== undefined) nextBefore = String(last.id);
  let names = new Map<string, string>();
  try {
    const devices = await conn.get('/v1/devices?limit=100', nexusCloudDevicePageSchema);
    names = new Map(devices.devices.map((d) => [d.deviceId, d.name]));
  } catch {
    // Names are a convenience; ids are still shown.
  }
  return {
    apiUrl: conn.apiUrl,
    projectId: project ?? null,
    items: events.map((e) => ({
      at: e.at,
      action: e.action,
      target: e.target ?? null,
      deviceId: e.actorDeviceId ?? null,
      deviceName: e.actorDeviceId ? (names.get(e.actorDeviceId) ?? null) : null,
      thisDevice: e.actorDeviceId === conn.device.deviceId,
      detail: e.detail ?? null,
      note: nexusActivityNote(e.action, e.detail ?? null, names),
    })),
    nextBefore,
    warnings: conn.warnings,
  };
}
