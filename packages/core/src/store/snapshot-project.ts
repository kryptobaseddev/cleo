/** Project identity and resume declarations in local store snapshots (T15975). */
import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { StoreRestoreResult } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  PROJECT_MANIFEST_FILE,
  parseProjectManifest,
  parseProjectResumeAnchors,
  readDeclaredProjectIdentity,
  readProjectIdFile,
} from '@cleocode/paths';
import { CleoError } from '../errors.js';

const fix =
  'Recover the matching .cleo/project.json from version control or a portable project export, then check cleo briefing.';
const digest = (raw: string) => createHash('sha256').update(raw).digest('hex');
const maxManifestBytes = 1024 * 1024;

function refuse(reason: string): never {
  // @sync-invariant none:local-only validate the private snapshot before any live store change
  throw new CleoError(ExitCode.VALIDATION_ERROR, 'E_RESTORE_PROJECT: ' + reason, { fix });
}

function readLocal(dir: string) {
  const file = join(dir, PROJECT_MANIFEST_FILE);
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxManifestBytes)
        refuse('expected a regular project.json of at most 1 MiB');
      const bytes = readFileSync(fd);
      if (!isUtf8(bytes)) refuse('project.json must be UTF-8');
      return bytes.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function decode(raw: string) {
  const parsed = parseProjectManifest(raw);
  if (parsed.status !== 'valid') refuse('invalid project identity in project.json');
  const id = parsed.manifest.id;
  const declaration = parseProjectResumeAnchors(raw, id);
  if (declaration.status === 'valid') return { id, anchors: declaration.anchors };
  if (declaration.status === 'absent') return { id, anchors: null };
  return refuse(declaration.reason);
}

function checkIdentity(dir: string, id: string) {
  // A pinned CLEO_DIR may not have a project root at its parent.
  if (basename(dir) !== '.cleo') return;
  const root = dirname(dir);
  const legacy = readProjectIdFile(root);
  const cached = readDeclaredProjectIdentity(root)?.infoProjectId;
  if (
    legacy.status === 'invalid' ||
    (legacy.status === 'valid' && legacy.projectId !== id) ||
    (cached !== undefined && cached !== id)
  )
    refuse('conflicting project identity');
}

/** Capture exact bytes without following links. A broken manifest must not suppress a store backup. */
export function captureSnapshotProject(dir: string) {
  try {
    const body = readLocal(dir);
    if (body === null) return { status: 'absent' } as const;
    checkIdentity(dir, decode(body).id);
    return { status: 'included', sha256: digest(body), body } as const;
  } catch {
    return { status: 'invalid' } as const;
  }
}

function readSaved(db: Pick<DatabaseSync, 'prepare'>) {
  if (
    !db
      .prepare("SELECT 1 FROM pragma_table_info('_store_generation') WHERE name='project_json'")
      .get()
  )
    return undefined;
  // Allow for JSON escaping plus the small status and digest fields.
  const row = db
    .prepare(
      'SELECT project_json FROM main._store_generation WHERE id=1 AND length(CAST(project_json AS BLOB)) <= ?',
    )
    .get(6 * maxManifestBytes + 256);
  if (typeof row?.project_json !== 'string') refuse('missing or oversized project.json record');
  const saved: unknown = JSON.parse(row.project_json);
  if (!saved || typeof saved !== 'object' || !('status' in saved))
    refuse('invalid project.json record');
  if (saved.status === 'absent' && Object.keys(saved).length === 1) return null;
  if (
    saved.status !== 'included' ||
    !('body' in saved) ||
    typeof saved.body !== 'string' ||
    Buffer.byteLength(saved.body) > maxManifestBytes ||
    !('sha256' in saved) ||
    digest(saved.body) !== saved.sha256
  )
    refuse('missing or damaged project.json in snapshot');
  return saved.body;
}

/** Verify the saved declaration against this image and the destination before any swap. */
export function planSnapshotProject(db: Pick<DatabaseSync, 'prepare'>, dir: string) {
  const raw = readSaved(db);
  const local = readLocal(dir);
  const incoming = typeof raw === 'string' ? decode(raw) : null;
  const existing = local === null ? null : decode(local);
  if (incoming) {
    checkIdentity(dir, incoming.id);
    if (existing && existing.id !== incoming.id)
      refuse('destination project identity differs from snapshot');
    if (existing && !isDeepStrictEqual(incoming.anchors, existing.anchors))
      refuse(
        'destination resume anchors differ from snapshot. Keep the newer declaration and reconcile in a separate directory.',
      );
  }
  const anchors = (existing ?? incoming)?.anchors;
  if (anchors) {
    const required = new Set(anchors.rootTaskIds);
    if (anchors.continuation?.kind === 'task') required.add(anchors.continuation.id);
    const exists = db.prepare('SELECT 1 FROM main.tasks_tasks WHERE id=?');
    for (const id of required) if (!exists.get(id)) refuse('unresolved resume task ' + id);
  }
  const report: NonNullable<StoreRestoreResult['projectManifest']> =
    typeof raw === 'string'
      ? { state: existing ? 'retained' : 'would-restore', sha256: digest(local ?? raw) }
      : { state: raw === null && !existing ? 'undeclared' : 'unverified' };
  return {
    report,
    local,
    raw: raw ?? null,
    document: anchors?.continuation?.kind === 'document' ? anchors.continuation : null,
  };
}

/** Recheck the live declaration under the store restore marker. Never replace a racing writer. */
export function publishSnapshotProject(dir: string, plan: ReturnType<typeof planSnapshotProject>) {
  if (readLocal(dir) !== plan.local) refuse('project.json changed during restore');
  if (plan.report.state !== 'would-restore' || plan.raw === null) return;
  const file = join(dir, PROJECT_MANIFEST_FILE);
  const tmp = file + '.restore-' + randomUUID();
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeFileSync(fd, plan.raw, { flush: true });
    linkSync(tmp, file);
  } finally {
    closeSync(fd);
    unlinkSync(tmp);
  }
}

/** Explain missing legacy coverage without implying a usable board. */
export function projectRestoreWarning(reason: string) {
  return 'Board recovery unverified: ' + reason + '. ' + fix;
}
