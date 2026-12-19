/**
 * The system-tier Cleo orchestrator: its record, its registration on install
 * and upgrade, and its device-wide status (T15166, spec `cleo-orchestrator`).
 *
 * The record is `<cleoHome>/orchestrator.json`, outside every project. It is
 * created once, atomically, and never overwritten by install or upgrade: an
 * existing record is left as it is, and an unreadable one is reported, never
 * replaced. Only an explicit owner name changes it.
 *
 * @task T15166
 * @epic T15152
 */

import { randomUUID } from 'node:crypto';
import { linkSync, readFileSync, unlinkSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  DEFAULT_ORCHESTRATOR_NAME,
  ORCHESTRATOR_RECORD_FILE,
  type OrchestratorAgentView,
  type OrchestratorProjectView,
  type OrchestratorRecord,
  type OrchestratorRegisterResult,
  type OrchestratorStatus,
  type OrchestratorTrigger,
} from '@cleocode/contracts/orchestrator.js';
import { eq } from 'drizzle-orm';
import { CleoError } from '../errors.js';
import { getCleoHome } from '../paths.js';
import { atomicWriteJson } from '../store/atomic.js';

/** What the `agents` list is, and what it misses (T15170-T15174 cover discovery). */
const AGENTS_NOTE =
  'agents are active session rows: a session never ended still appears live, and agents that run no CLEO session (AgentMBX-only) are not shown yet (T15170-T15174)';

/** Lowercase kebab-case, 1 to 64 characters, starting with a letter. */
const NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;

/**
 * Absolute path of the orchestrator record.
 *
 * @param cleoHome - CLEO home directory; defaults to {@link getCleoHome}.
 * @returns `<cleoHome>/orchestrator.json`.
 */
export function orchestratorRecordPath(cleoHome: string = getCleoHome()): string {
  return join(cleoHome, ORCHESTRATOR_RECORD_FILE);
}

/** Whether a parsed value is a schema-1 orchestrator record. */
function isRecord(value: unknown): value is OrchestratorRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    r['schemaVersion'] === 1 &&
    typeof r['name'] === 'string' &&
    NAME_RE.test(r['name']) &&
    (r['nameSource'] === 'default' || r['nameSource'] === 'owner') &&
    typeof r['deviceId'] === 'string' &&
    typeof r['registeredAt'] === 'string'
  );
}

/** A read of the record: absent, valid, or present but unreadable. */
type RecordRead =
  | { kind: 'absent' }
  | { kind: 'valid'; record: OrchestratorRecord }
  | { kind: 'invalid'; reason: string };

/** Read the record file without throwing. */
function readRecordFile(path: string): RecordRead {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'invalid', reason: `unreadable: ${(err as Error).message}` };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) return { kind: 'valid', record: parsed };
    return { kind: 'invalid', reason: 'not a schema-1 orchestrator record' };
  } catch {
    return { kind: 'invalid', reason: 'not valid JSON' };
  }
}

/**
 * Read the orchestrator record.
 *
 * @param cleoHome - CLEO home directory; defaults to {@link getCleoHome}.
 * @returns The record, or null when none is registered or the file is unreadable.
 */
export function readOrchestratorRecord(cleoHome?: string): OrchestratorRecord | null {
  const read = readRecordFile(orchestratorRecordPath(cleoHome));
  return read.kind === 'valid' ? read.record : null;
}

/**
 * Write `content` to `path` only if `path` does not exist yet, atomically:
 * a complete temp file is hard-linked into place, which fails when another
 * writer got there first, so a race or a crash never leaves a partial record.
 *
 * @returns true when this call created the file.
 */
async function createExclusive(path: string, content: string): Promise<boolean> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, content, { mode: 0o600 });
  try {
    linkSync(tmp, path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  } finally {
    unlinkSync(tmp);
  }
}

/** Options for {@link registerOrchestrator}. */
export interface RegisterOrchestratorOptions {
  /** What is registering: install (postinstall), upgrade, or the owner by hand. */
  trigger: OrchestratorTrigger;
  /** Owner-chosen name; omitted by install and upgrade, which never rename. */
  name?: string;
  /** Report what would happen without writing. */
  dryRun?: boolean;
  /** CLEO home directory; defaults to {@link getCleoHome}. */
  cleoHome?: string;
}

/**
 * Register the system-tier orchestrator. Idempotent: the first call creates the
 * record (name `cleo`, the owner's choice in D11286, unless a name is given); later calls without a name
 * leave it unchanged; a call with a new owner name renames it. An unreadable
 * record is reported as `invalid` and never overwritten.
 *
 * @param options - Trigger, optional owner name, dry run and home override.
 * @returns The outcome, the record path and the record.
 * @throws {CleoError} VALIDATION_ERROR when `name` is not lowercase kebab-case.
 * @example
 * ```ts
 * const { outcome } = await registerOrchestrator({ trigger: 'install' });
 * ```
 */
export async function registerOrchestrator(
  options: RegisterOrchestratorOptions,
): Promise<OrchestratorRegisterResult> {
  const { trigger, name, dryRun = false } = options;
  if (name !== undefined && !NAME_RE.test(name)) {
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Invalid orchestrator name "${name}": use lowercase letters, digits and hyphens, starting with a letter (max 64).`,
      { fix: `cleo orchestrator register --name ${DEFAULT_ORCHESTRATOR_NAME}` },
    );
  }
  const path = orchestratorRecordPath(options.cleoHome);
  const existing = readRecordFile(path);
  const now = new Date().toISOString();

  if (existing.kind === 'invalid') {
    return { outcome: 'invalid', path, record: null, reason: existing.reason };
  }

  if (existing.kind === 'valid') {
    const record = existing.record;
    if (name === undefined || (name === record.name && record.nameSource === 'owner')) {
      return { outcome: 'unchanged', path, record };
    }
    const renamed: OrchestratorRecord = { ...record, name, nameSource: 'owner', updatedAt: now };
    if (dryRun) return { outcome: 'would-rename', path, record: renamed };
    await atomicWriteJson(path, renamed, { mode: 0o600 });
    return { outcome: 'renamed', path, record: renamed };
  }

  const { currentDeviceId } = await import('../nexus/path-map.js');
  const record: OrchestratorRecord = {
    schemaVersion: 1,
    name: name ?? DEFAULT_ORCHESTRATOR_NAME,
    // D11286: the owner chose `cleo`, so the default name is already the owner's.
    nameSource: 'owner',
    mode: 'local',
    deviceId: currentDeviceId(),
    hostname: hostname(),
    platform: process.platform,
    registeredAt: now,
    registeredBy: trigger,
    updatedAt: now,
  };
  if (dryRun) return { outcome: 'would-create', path, record };
  if (await createExclusive(path, `${JSON.stringify(record, null, 2)}\n`)) {
    return { outcome: 'created', path, record };
  }
  // Another writer created it between our read and our link: theirs stands.
  return registerOrchestrator(options);
}

/**
 * The orchestrator's device-wide view: its record, this device, every
 * registered project and every active session, readable from any directory.
 * Each part that cannot be read becomes a warning; the rest is still returned.
 *
 * @param cleoHome - CLEO home directory; defaults to {@link getCleoHome}.
 * @returns The status view.
 */
export async function getOrchestratorStatus(cleoHome?: string): Promise<OrchestratorStatus> {
  const warnings: string[] = [];
  const recordPath = orchestratorRecordPath(cleoHome);
  const read = readRecordFile(recordPath);
  if (read.kind === 'invalid') warnings.push(`orchestrator record ${recordPath}: ${read.reason}`);
  const orchestrator = read.kind === 'valid' ? read.record : null;

  const { currentDeviceId } = await import('../nexus/path-map.js');
  const device = { deviceId: currentDeviceId(), hostname: hostname(), platform: process.platform };

  let projects: OrchestratorProjectView[] = [];
  const names = new Map<string, string>();
  try {
    const { nexusList } = await import('../nexus/registry.js');
    projects = (await nexusList()).map((p) => {
      names.set(p.projectId, p.name);
      return {
        projectId: p.projectId,
        name: p.name,
        path: p.path,
        healthStatus: p.healthStatus,
        remote: p.remote === true,
      };
    });
  } catch (err) {
    warnings.push(`project registry: ${(err as Error).message}`);
  }

  let agents: OrchestratorAgentView[] = [];
  try {
    const [{ openDualScopeDb }, { sessionManifest }] = await Promise.all([
      import('../store/dual-scope-db.js'),
      import('../store/schema/cleo-global/session-manifest.js'),
    ]);
    const { db } = await openDualScopeDb('global');
    const rows = await db
      .select()
      .from(sessionManifest)
      .where(eq(sessionManifest.status, 'active'))
      .all();
    agents = rows.map((row) => ({
      sessionId: row.sessionId,
      name: row.name,
      projectId: row.projectId,
      projectName: row.projectId ? (names.get(row.projectId) ?? null) : null,
      projectPath: row.projectPath,
      startedAt: row.startedAt,
    }));
  } catch (err) {
    warnings.push(`session manifest: ${(err as Error).message}`);
  }

  const status: OrchestratorStatus = {
    registered: orchestrator !== null,
    recordPath,
    orchestrator,
    nameConfirmed: orchestrator?.nameSource === 'owner',
    device,
    projects,
    agents,
    agentsNote: AGENTS_NOTE,
    warnings,
  };
  if (orchestrator === null && read.kind === 'absent') status.fix = 'cleo orchestrator register';
  else if (orchestrator !== null && orchestrator.nameSource === 'default') {
    status.fix = `cleo orchestrator register --name ${DEFAULT_ORCHESTRATOR_NAME}`;
  }
  return status;
}
