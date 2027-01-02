/** Local project link reads shared by startup and the Nexus client. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NexusProjectLink } from '@cleocode/contracts';
import { z } from 'zod';
import { resolveStoreCleoDir } from '../paths.js';

/** File name of the binding, inside the project's `.cleo/` directory. */
export const NEXUS_LINK_FILE = 'nexus-link.json';

const linkSchema = z.looseObject({
  apiUrl: z.string(),
  localProjectId: z.string(),
  remoteProjectId: z.string(),
  organizationId: z.string(),
  label: z.string().nullable(),
  streamId: z.string(),
  linkedAt: z.string(),
  replicaId: z.string().nullish(),
  nexusDeviceId: z.string().nullish(),
  attachedAt: z.string().nullish(),
});

/**
 * The file envelope. Entries are kept as raw records and parsed one by one
 * on read, so an entry this version cannot read (written by
 * a newer CLI) is carried through unchanged instead of dropping the file.
 */
export const linkFileSchema = z.looseObject({
  version: z.literal(1),
  links: z.record(z.string(), z.record(z.string(), z.json())),
});

/** A JSON value, as a link entry's raw fields hold them. */
export type LinkJson = z.infer<ReturnType<typeof z.json>>;

/** One parsed entry as the contract type, or `null` when this version cannot read it. */
function toLink(raw: Record<string, LinkJson> | undefined): NexusProjectLink | null {
  if (raw === undefined) return null;
  const parsed = linkSchema.safeParse(raw);
  if (!parsed.success) return null;
  const e = parsed.data;
  return {
    apiUrl: e.apiUrl,
    localProjectId: e.localProjectId,
    remoteProjectId: e.remoteProjectId,
    organizationId: e.organizationId,
    label: e.label,
    streamId: e.streamId,
    linkedAt: e.linkedAt,
    ...(e.replicaId ? { replicaId: e.replicaId } : {}),
    ...(e.nexusDeviceId ? { nexusDeviceId: e.nexusDeviceId } : {}),
    ...(e.attachedAt ? { attachedAt: e.attachedAt } : {}),
  };
}

/** The local link file, including any forward-compatible fields. */
export type NexusLinkFile = z.infer<typeof linkFileSchema>;

/**
 * Path of the binding file for a project: in the `.cleo/` its store lives in
 * (`resolveStoreCleoDir`: the resolver the database uses), so under a `CLEO_DIR`
 * pin the binding sits beside the pinned store (T14153).
 *
 * @param projectRoot - Project root.
 * @returns `<store .cleo>/nexus-link.json`.
 */
export function nexusLinkPath(projectRoot: string): string {
  return join(resolveStoreCleoDir(projectRoot), NEXUS_LINK_FILE);
}

/** Read the binding file; missing or malformed reads as empty. */
function readLinkFile(path: string): NexusLinkFile {
  try {
    const parsed = linkFileSchema.safeParse(JSON.parse(readFileSync(path, 'utf-8')));
    if (parsed.success) return parsed.data;
  } catch {
    /* missing or unreadable */
  }
  return { version: 1, links: {} };
}

/**
 * The stored binding for a project and origin, if any.
 *
 * @param projectRoot - Project root.
 * @param apiUrl - API URL (any URL on the origin).
 * @returns The binding, or `null`.
 */
export function readNexusProjectLink(projectRoot: string, apiUrl: string): NexusProjectLink | null {
  return toLink(readLinkFile(nexusLinkPath(projectRoot)).links[new URL(apiUrl).origin]);
}

/**
 * Every stored binding of a project, one per origin (T13231). An entry this
 * version cannot read is listed in `unreadable` by origin, never dropped
 * silently.
 *
 * @param projectRoot - Project root.
 * @returns The readable bindings and the origins of unreadable ones.
 */
export function readNexusProjectLinks(projectRoot: string): {
  links: NexusProjectLink[];
  unreadable: string[];
} {
  const links: NexusProjectLink[] = [];
  const unreadable: string[] = [];
  for (const [origin, raw] of Object.entries(readLinkFile(nexusLinkPath(projectRoot)).links)) {
    const link = toLink(raw);
    if (link) links.push(link);
    else unreadable.push(origin);
  }
  return { links, unreadable };
}
