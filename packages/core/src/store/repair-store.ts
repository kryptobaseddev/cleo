/** Lossless whole-store repair: copy, salvage, merge, migrate, validate, atomic commit. */
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type {
  StoreDamageNotice,
  StoreGeneration,
  StoreRepairOptions,
  StoreRepairPhase,
  StoreRepairReceipt,
  StoreRestoreIntentMarker,
} from '@cleocode/contracts/db-recovery.js';
import { boundedExecOptions } from '@cleocode/paths';
import { CleoError } from '../errors.js';
import { queryLogs } from '../observability/index.js';
import { pushWarning } from '../output.js';
import { allocateScratch, releaseScratch } from '../paths.js';
import { isMissingProjectError } from '../project-scope.js';
import { lockCompromiseTracker, withLock } from './lock.js';
import {
  captureStoreRestoreIntent,
  inspectStoreRestoreIntent,
  openCleoDbSnapshot,
  prepareStoreRestoreIntent,
  STORE_EMPTIED_DETAIL,
  storeEmptied,
} from './open-cleo-db.js';
import {
  advanceStoreGeneration,
  collectStoreSnapshotCandidates,
  readStoreGeneration,
} from './recover-malformed-db.js';
import {
  assertRepairOriginals,
  assertRepairQuiescent,
  commitRepairImage,
  copyRepairOriginals,
  copyRepairWalView,
  inspectStoreIntegrity,
  prepareRepairCommit,
  repairFileHash,
  repairFsync,
} from './repair-store-files.js';
import { repairTableCounts, salvageIntoSnapshot } from './repair-store-salvage.js';
import {
  acknowledgeStoreLoss,
  holdRestoreMarker,
  storeCorruptError,
  writeStoreDamageNotice,
  writeStoreRestoreIntentMarker,
} from './restore-marker.js';
import {
  markStoreCopy,
  schemaWriteRefusal,
  WorktreeBuildSchemaError,
} from './worktree-build-guard.js';

/** The project's store, or undefined outside a project, where only the global store applies. */
async function projectStorePath(projectRoot: string): Promise<string | undefined> {
  const { resolveDualScopeDbPath } = await import('./dual-scope-db.js');
  try {
    return resolveDualScopeDbPath('project', projectRoot);
  } catch (error) {
    if (isMissingProjectError(error)) return;
    throw error;
  }
}

/**
 * The error's exact repair command also handles global damage encountered by
 * a project command, or outside any project. An explicit global scope restricts
 * repair to that store.
 */
export async function repairStoresFromDoctor(
  opts: StoreRepairOptions,
): Promise<StoreRepairReceipt[]> {
  const stores: StoreRepairReceipt[] = [];
  const repair = async (scope: StoreRepairOptions['scope']): Promise<void> => {
    const receipt = await repairStore({ ...opts, scope });
    stores.push(receipt);
    if (receipt.status === 'repaired')
      pushWarning({
        // @sync-invariant none:local-only reports the local recovery receipt; no replicated write rejection
        code: 'W_DB_REPAIRED',
        severity: 'warn',
        message: describeStoreRepair(receipt),
      });
  };
  const { resolveDualScopeDbPath } = await import('./dual-scope-db.js');
  const global = resolveDualScopeDbPath('global');
  const inProject =
    opts.scope !== 'global' && (await projectStorePath(opts.projectRoot)) !== undefined;
  if (!inProject || !inspectStoreIntegrity(global).healthy || pendingCheckpoint(global, 'global'))
    await repair('global');
  if (inProject) await repair(opts.scope);
  return stores;
}

/** Acknowledge possible loss with the same store selection as {@link repairStoresFromDoctor}. */
export async function acknowledgeStoreLossFromDoctor(
  opts: Pick<StoreRepairOptions, 'projectRoot' | 'scope'>,
): Promise<StoreDamageNotice[]> {
  const { resolveDualScopeDbPath } = await import('./dual-scope-db.js');
  const { resolveAuditActor } = await import('./sync/write-actor.js');
  const project = opts.scope === 'global' ? undefined : await projectStorePath(opts.projectRoot);
  return [resolveDualScopeDbPath('global'), project].flatMap(
    (target) => (target && acknowledgeStoreLoss(target, resolveAuditActor())) || [],
  );
}

/** The table that shows at a glance whether a store kept its contents. */
const ANCHOR = {
  project: { table: 'tasks_tasks', label: 'tasks' },
  global: { table: 'nexus_project_registry', label: 'projects' },
} as const;

/** What a repair restored, from when, and the rows only one of its sources had. */
export function describeStoreRepair(receipt: StoreRepairReceipt): string {
  const { table, label } = ANCHOR[receipt.scope];
  const anchor = receipt.tables[table];
  let fromDamaged = 0;
  for (const t of Object.values(receipt.tables)) {
    if (t.rebuilt) continue;
    fromDamaged += t.merged;
  }
  const written = receipt.damagedAt ?? 'an unknown date';
  const source = receipt.snapshot
    ? `Newest verified backup: ${receipt.snapshot} from ${receipt.snapshotAt}, with ${anchor?.snapshot ?? 0} ${label}`
    : `No verified backup, so nothing shows how many ${label} there were`;
  const differences = receipt.snapshot
    ? ` ${fromDamaged} rows were added or updated from the damaged file.`
    : '';
  return (
    `${receipt.target}: ${source}. Damaged file, last written ${written}: ` +
    `${anchor?.salvaged ?? 0} ${label} readable.${differences} ` +
    `Repaired store: ${anchor?.final ?? 0} ${label}. ${receipt.missing ?? 'No row was lost.'} ` +
    `The damaged original is kept in ${receipt.quarantineDir}.`
  );
}

/** What a repair with possible loss cannot vouch for, with the evidence already on disk. */
function whatMayBeMissing(receipt: StoreRepairReceipt, projectRoot: string): string {
  if (!receipt.snapshotAt) return 'Unknown what is missing: whatever could not be read.';
  const parts = [`Unknown what is missing: anything written after ${receipt.snapshotAt} may be.`];
  // Only a project keeps a log of its changes; the global store has just the two dates.
  if (receipt.scope === 'project') {
    const changes = queryLogs(
      { since: receipt.snapshotAt, subsystem: 'audit' },
      { since: receipt.snapshotAt },
      projectRoot,
    )
      .entries.filter(
        ({ extra }) =>
          extra.gateway === 'mutate' && extra.success === true && extra.domain !== 'admin',
      )
      .sort((a, b) => a.time.localeCompare(b.time));
    const last = changes.at(-1);
    if (last)
      parts.push(
        `The project log shows ${changes.length} successful changes since then, the last at ${last.time} (${last.extra.domain}.${last.extra.operation}).`,
      );
  }
  const unchecked = Object.values(receipt.tables).reduce(
    (sum, t) => sum + (t.possiblyResurrected ?? 0),
    0,
  );
  if (unchecked > 0)
    parts.push(
      `${unchecked} rows come from the backup unchecked, so items deleted after it may be back.`,
    );
  return parts.join(' ');
}

/**
 * Whether a validated repair may lack rows the store had. Anything the salvage could not
 * read completely counts, except the migration journal, which the migrations rebuild.
 */
function mayHaveLostRows(receipt: StoreRepairReceipt, original: string): boolean {
  if (receipt.delta === false) return false; // a chosen snapshot-only restore
  if (statSync(original).size === 0) return true;
  const tables = Object.entries(receipt.tables).filter(([name]) => name !== '__drizzle_migrations');
  return (
    !tables.some(([, t]) => t.salvaged > 0) ||
    tables.some(
      ([, t]) => t.unreadable !== 0 || (!t.rebuilt && t.final + (t.deleted ?? 0) < t.salvaged),
    )
  );
}

/** Validate a private copy. Never probe the live file with SQLite. */
function verify(
  file: string,
  base: Readonly<Record<string, number>> = {},
  checkForeignKeys = true,
): Record<string, number> {
  const snap = openCleoDbSnapshot(file, { applyPragmas: false, loadSqliteVec: true });
  try {
    const checks = snap.db.prepare('PRAGMA integrity_check').all();
    if (checks.length !== 1 || checks[0]?.integrity_check !== 'ok')
      // @sync-invariant none:local-only local recovery refuses before publishing a staged store image
      throw new Error(`integrity_check failed: ${JSON.stringify(checks)}`);
    const foreign = checkForeignKeys ? snap.db.prepare('PRAGMA foreign_key_check').all() : [];
    if (foreign.length > 0)
      // @sync-invariant none:local-only local recovery refuses before publishing a staged store image
      throw new Error(`foreign_key_check failed: ${JSON.stringify(foreign.slice(0, 10))}`);
    const counts = repairTableCounts(snap.db);
    for (const [table, n] of Object.entries(base)) {
      if ((counts[table] ?? -1) < n)
        // @sync-invariant none:local-only local recovery refuses before publishing a staged store image
        throw new Error(`Repair would shrink ${table}: ${n} to ${counts[table] ?? 'missing'}`);
    }
    return counts;
  } finally {
    snap.close();
  }
}

function receiptFile(receipt: StoreRepairReceipt): void {
  if (receipt.quarantineDir === null) return;
  const file = join(receipt.quarantineDir, 'receipt.json');
  const temporary = `${file}.tmp`;
  if (receipt.recovery?.rows.length) {
    receipt.recovery.file = join(receipt.quarantineDir, 'recovery.json');
    const recoveryTemp = `${receipt.recovery.file}.tmp`;
    writeFileSync(recoveryTemp, `${JSON.stringify(receipt.recovery.rows, null, 2)}\n`, {
      mode: 0o600,
    });
    repairFsync(recoveryTemp);
    renameSync(recoveryTemp, receipt.recovery.file);
  }
  writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  repairFsync(temporary);
  renameSync(temporary, file);
  if (process.platform !== 'win32') repairFsync(receipt.quarantineDir);
}

/** Match only a published image from an interrupted repair, never an ordinary healthy WAL. */
function pendingCheckpoint(
  target: string,
  scope: 'project' | 'global',
): StoreRepairReceipt | undefined {
  const root = join(dirname(target), 'quarantine');
  if (!existsSync(root)) return undefined;
  for (const name of readdirSync(root).sort().reverse()) {
    const dir = join(root, name);
    const file = join(dir, 'receipt.json');
    try {
      if (!lstatSync(dir).isDirectory()) continue;
      // Completed receipts may contain large excluded payloads; read their metadata first.
      const fd = openSync(file, 'r');
      const bytes = Buffer.alloc(128 * 1024);
      let n: number;
      try {
        n = readSync(fd, bytes, 0, bytes.length, 0);
      } finally {
        closeSync(fd);
      }
      const header = bytes.subarray(0, n).toString('utf8');
      if (!header.includes(`\n  "target": ${JSON.stringify(target)},\n`)) continue;
      const status = /^ {2}"status": "([^"]+)"/m.exec(header)?.[1];
      if (status === 'repaired') return undefined;
      if (status !== 'checkpoint-pending') continue;
      const receipt = JSON.parse(readFileSync(file, 'utf8')) as StoreRepairReceipt;
      if (
        receipt.version !== 1 ||
        receipt.status !== 'checkpoint-pending' ||
        receipt.scope !== scope ||
        receipt.target !== target ||
        receipt.quarantineDir !== dir ||
        !Array.isArray(receipt.diagnostics) ||
        !receipt.tables ||
        typeof receipt.tables !== 'object' ||
        Array.isArray(receipt.tables)
      )
        continue;
      if (
        !Object.values(receipt.tables).every(
          (t) => t && typeof t.final === 'number' && Number.isSafeInteger(t.final) && t.final >= 0,
        )
      )
        continue;
      if (
        typeof receipt.commitWalSha256 !== 'string' ||
        typeof receipt.commitMainSha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(receipt.commitWalSha256) ||
        !/^[a-f0-9]{64}$/.test(receipt.commitMainSha256)
      )
        continue;
      if (
        (existsSync(`${target}-wal`) &&
          repairFileHash(`${target}-wal`) === receipt.commitWalSha256) ||
        repairFileHash(target) === receipt.commitMainSha256
      )
        return receipt;
    } catch {
      /* An unrelated or unfinished receipt cannot authorize a checkpoint. */
    }
  }
  return undefined;
}

/** Checkpoint only after publication (or on a private dry-run copy), under repair exclusion. */
function checkpointImage(file: string): void {
  const handle = openCleoDbSnapshot(file, {
    readOnly: false,
    applyPragmas: false,
    loadSqliteVec: true,
  });
  try {
    const result = handle.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (Number(result?.busy) !== 0)
      // @sync-invariant none:local-only publication is valid but success waits for a verified checkpoint
      throw new Error(
        'Committed repair could not finish its checkpoint; rerun cleo doctor repair-store',
      );
  } finally {
    handle.close();
  }
  repairFsync(file);
  if (process.platform !== 'win32') repairFsync(dirname(file));
}

/** Apply an explicit recovery pin to the same snapshot inventory used by doctor. */
function candidates(target: string, opts: StoreRepairOptions) {
  const out = collectStoreSnapshotCandidates(target);
  const pin = opts.fromSnapshot;
  const ignored = inspectStoreRestoreIntent(target)?.ignoredSnapshots ?? [];
  if (pin && isAbsolute(pin) && !out.some((s) => s.path === resolve(pin)))
    out.push({ path: resolve(pin), timestampMs: statSync(pin).mtimeMs, source: 'system-snapshot' });
  return out
    .filter((s) => !pin || s.path === resolve(opts.cwd, pin) || basename(s.path).includes(pin))
    .filter((s) => {
      if (pin || opts.restoreSnapshot || ignored.length === 0) return true;
      try {
        const hash = repairFileHash(s.path);
        return !ignored.some((f) => f.sha256 === hash);
      } catch {
        return true;
      }
    })
    .sort((a, b) => b.timestampMs - a.timestampMs);
}

/** Report commit-message references; absence is evidence to investigate, never a new task. */
function missingTasks(staged: string, receipt: StoreRepairReceipt, projectRoot: string): string[] {
  if (receipt.scope !== 'project') return [];
  const args = [
    'log',
    '--format=%B',
    ...(receipt.snapshotAt ? [`--since=${receipt.snapshotAt}`] : []),
  ];
  const log = spawnSync(
    'git',
    args,
    boundedExecOptions({
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
    }),
  );
  if (log.error || log.status !== 0) {
    receipt.diagnostics.push(`git log unavailable: ${log.error?.message ?? log.stderr.trim()}`);
    return [];
  }
  const ids = new Set(log.stdout.match(/\bT\d+\b/g) ?? []);
  const db = openCleoDbSnapshot(staged, { applyPragmas: false, loadSqliteVec: true });
  try {
    const has = db.db.prepare('SELECT 1 FROM main.tasks_tasks WHERE id = ?');
    return [...ids].filter((id) => has.get(id) === undefined).sort();
  } finally {
    db.close();
  }
}

async function migrate(staged: string, scope: 'project' | 'global'): Promise<void> {
  const { openDualScopeDbAtPath } = await import('./dual-scope-db.js');
  const handle =
    scope === 'project'
      ? await openDualScopeDbAtPath('project', staged, undefined, { dedicated: true })
      : await openDualScopeDbAtPath('global', staged, undefined, { dedicated: true });
  handle.close();
}

/**
 * Repair project or global cleo.db with no destructive pre-commit step.
 * Quarantine originals are never opened by SQLite; all work uses expendable
 * copies. Publishing a validated, full-image WAL is the only live mutation.
 */
export async function repairStore(opts: StoreRepairOptions): Promise<StoreRepairReceipt> {
  const scope = opts.scope ?? 'project';
  const { resolveDualScopeDbPath } = await import('./dual-scope-db.js');
  const target =
    scope === 'project'
      ? resolveDualScopeDbPath('project', opts.projectRoot)
      : resolveDualScopeDbPath('global');
  let receipt: StoreRepairReceipt = {
    version: 1,
    scope,
    target,
    startedAt: new Date().toISOString(),
    status: 'prepared',
    quarantineDir: null,
    snapshot: null,
    snapshotAt: null,
    delta: opts.noDelta !== true,
    restoreIntent: !opts.noDelta && (opts.restoreSnapshot || opts.fromSnapshot) ? null : undefined,
    files: [],
    tables: {},
    missingTaskIds: [],
    diagnostics: [],
    integrityOK: false,
  };
  Object.setPrototypeOf(receipt.tables, null);
  if (!existsSync(target)) {
    receipt.status = 'absent';
    receipt.integrityOK = true;
    return receipt;
  }
  const fromSnapshot = opts.fromSnapshot ? resolve(opts.cwd, opts.fromSnapshot) : undefined;
  const inspection = inspectStoreIntegrity(target, fromSnapshot);
  receipt.freshness = inspection.freshness;
  if (opts.restoreSnapshot !== true && inspection.healthy && !pendingCheckpoint(target, scope)) {
    receipt.status = 'healthy';
    receipt.integrityOK = true;
    return receipt;
  }
  // T16107: the repaired image carries this build's schema.
  const refusal =
    opts.dryRun || (inspection.healthy && opts.restoreSnapshot !== true)
      ? null
      : schemaWriteRefusal(target);
  // @sync-invariant none:local-only an unreleased build does not replace a store it may not migrate
  if (refusal !== null) throw new WorktreeBuildSchemaError(refusal);
  const scratch = allocateScratch({ owner: 'store/repair-store', purpose: 'repair' });
  const holderWaitMs = opts.openTime ? 2_000 : undefined;
  let assertCommitGuard = (): void => {};
  const phase = (name: StoreRepairPhase): void => {
    receiptFile(receipt);
    opts.onPhase?.(name);
  };
  /** Make later opens refuse at once instead of examining the same damage again. */
  const stopOpens = (message: string): Error => {
    if (opts.openTime && receipt.quarantineDir)
      writeStoreDamageNotice({
        target,
        state: 'stopped',
        message,
        quarantineDir: receipt.quarantineDir,
      });
    // @sync-invariant none:local-only local recovery refuses before publishing a staged store image
    return new Error(message);
  };
  const execute = async (): Promise<StoreRepairReceipt> => {
    let committed = false;
    let checkpointed = false;
    let intentMarker: StoreRestoreIntentMarker | undefined;
    const finishCheckpoint = (file: string, expected: Readonly<Record<string, number>>): void => {
      phase('checkpoint');
      checkpointImage(file);
      phase('checkpointed');
      const alone = join(scratch, 'checkpoint-main.db');
      copyRepairOriginals(file, alone, false);
      verify(alone, expected);
      if (!opts.dryRun && receipt.restoreIntent !== undefined) {
        intentMarker ??= prepareStoreRestoreIntent(
          target,
          receipt.restoreIntent,
          repairFileHash(file),
        );
        writeStoreRestoreIntentMarker({ ...intentMarker, state: 'committed' });
      }
      checkpointed = true;
      receipt.integrityOK = true;
      receipt.status = opts.dryRun ? 'dry-run' : 'repaired';
      phase('receipt');
    };
    try {
      // Re-check after admission: a different repair may have won the race.
      const current = inspectStoreIntegrity(target, fromSnapshot);
      receipt.freshness = current.freshness;
      if (opts.restoreSnapshot !== true && current.healthy) {
        const pending = pendingCheckpoint(target, scope);
        if (!pending) {
          receipt.status = 'healthy';
          receipt.integrityOK = true;
          return receipt;
        }
        receipt = opts.dryRun ? { ...pending, quarantineDir: null } : pending;
        receipt.diagnostics.push('Resuming the checkpoint of an already-published repair image');
        const counts = Object.fromEntries(
          Object.entries(receipt.tables).map(([table, t]) => [table, t.final]),
        );
        if (opts.dryRun) {
          const preview = join(scratch, 'checkpoint-preview.db');
          copyRepairOriginals(target, preview);
          finishCheckpoint(preview, counts);
        } else {
          committed = true;
          await assertRepairQuiescent(target, receipt.diagnostics, holderWaitMs);
          assertCommitGuard();
          finishCheckpoint(target, counts);
        }
        return receipt;
      }
      if (!opts.dryRun) {
        await assertRepairQuiescent(target, receipt.diagnostics, holderWaitMs);
        if (current.detail === STORE_EMPTIED_DETAIL && !storeEmptied(target)) {
          // Another process was creating the store; it had no bytes yet.
          receipt.status = 'healthy';
          receipt.integrityOK = true;
          return receipt;
        }
        const root = join(dirname(target), 'quarantine');
        mkdirSync(root, { recursive: true, mode: 0o700 });
        receipt.quarantineDir = mkdtempSync(
          join(root, `${receipt.startedAt.replace(/[:.]/g, '-')}-`),
        );
      }
      const work = receipt.quarantineDir ?? scratch;
      const original = join(work, basename(target));
      receipt.damagedAt = statSync(target).mtime.toISOString();
      receipt.files = copyRepairOriginals(target, original);
      phase('quarantine');
      const withWal = join(scratch, 'with-wal.db');
      const withoutWal = join(scratch, 'without-wal.db');
      copyRepairOriginals(original, withWal);
      copyRepairOriginals(original, withoutWal, false);
      phase('diagnose');
      if (receipt.freshness?.length) receipt.diagnostics.push(current.detail);
      const staged = join(work, 'merged.db');
      markStoreCopy(staged, target); // T16107
      const divergentSources = new Set(
        receipt.freshness
          ?.filter((f) => f.kind === 'snapshot' && f.authoritative !== false)
          .map((f) => f.source),
      );
      for (const candidate of candidates(target, opts)) {
        if (
          !opts.fromSnapshot &&
          !opts.noDelta &&
          divergentSources.size > 0 &&
          !divergentSources.has(candidate.path)
        )
          continue;
        const probe = join(scratch, 'snapshot.db');
        try {
          copyRepairOriginals(candidate.path, probe);
          const counts = verify(probe, {}, false);
          const db = openCleoDbSnapshot(probe, { applyPragmas: false, loadSqliteVec: true });
          let shape = false;
          try {
            const has = (name: string): boolean =>
              db.db
                .prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?")
                .get(name) !== undefined;
            shape =
              scope === 'project'
                ? has('tasks_tasks')
                : has('nexus_project_registry') && !has('tasks_tasks');
            if (shape) db.db.exec(`VACUUM INTO '${staged.replaceAll("'", "''")}'`);
          } finally {
            db.close();
          }
          if (!shape) continue;
          receipt.snapshot = candidate.path;
          receipt.snapshotAt = new Date(candidate.timestampMs).toISOString();
          for (const [table, n] of Object.entries(counts))
            receipt.tables[table] = {
              snapshot: n,
              salvaged: 0,
              merged: 0,
              unreadable: 0,
              final: n,
            };
          break;
        } catch (error) {
          receipt.diagnostics.push(
            `snapshot ${candidate.path}: ${error instanceof Error ? error.message : String(error)}`,
          );
          rmSync(staged, { force: true });
        } finally {
          for (const s of ['', '-wal', '-shm', '-journal']) rmSync(probe + s, { force: true });
        }
      }
      if (!existsSync(staged) && (opts.fromSnapshot || opts.noDelta))
        // @sync-invariant none:local-only local recovery refuses before publishing a staged store image
        throw new Error('No validated whole-store snapshot matches the requested recovery');
      if (
        receipt.delta &&
        receipt.freshness?.some((f) => f.unreadable) &&
        !receipt.freshness.some((f) => f.kind === 'snapshot' && f.authoritative !== false)
      )
        // @sync-invariant none:local-only undecodable WAL commits require a newer recovery source
        throw stopOpens(
          `Unapplied WAL commits are unreadable and no newer snapshot proves recovery; originals remain quarantined in ${work}`,
        );
      if (opts.noDelta && receipt.snapshot)
        receipt.restoreIntent = captureStoreRestoreIntent(
          target,
          receipt.snapshot,
          receipt.startedAt,
        );
      // Upgrade the base before selecting shared columns; newer damaged values must fit.
      await migrate(staged, scope);
      phase('salvage');
      const views = [withWal, withoutWal];
      for (const finding of receipt.freshness ?? []) {
        if (
          finding.kind !== 'snapshot' ||
          finding.authoritative === false ||
          finding.source === receipt.snapshot
        )
          continue;
        const newer = join(scratch, `newer-snapshot-${views.length}.db`);
        copyRepairOriginals(finding.source, newer);
        verify(newer, {}, false);
        views.unshift(newer);
      }
      if (receipt.freshness?.some((f) => f.kind === 'wal')) {
        const walView = join(scratch, 'reapplied-wal.db');
        if (copyRepairWalView(original, walView)) views.unshift(walView);
      }
      const generations: StoreGeneration[] = [];
      for (const view of views) {
        let source: ReturnType<typeof openCleoDbSnapshot> | undefined;
        try {
          source = openCleoDbSnapshot(view, { applyPragmas: false, loadSqliteVec: true });
          const generation = readStoreGeneration(source.db);
          if (generation) generations.push(generation);
        } catch {
          // Damaged original metadata cannot establish ancestry; readable rows still salvage.
        } finally {
          source?.close();
        }
      }
      const finishJournal = receipt.delta ? salvageIntoSnapshot(staged, views, receipt) : undefined;
      phase('merge');
      await migrate(staged, scope);
      finishJournal?.();
      const { markSuspect } = await import('./sync/structural.js');
      const { syncSetTables } = await import('./sync/capture.js');
      const db = openCleoDbSnapshot(staged, {
        readOnly: false,
        applyPragmas: false,
        loadSqliteVec: true,
      });
      try {
        if (receipt.delta && (generations.length > 0 || readStoreGeneration(db.db)))
          advanceStoreGeneration(db.db, target, generations);
        if (receipt.delta && receipt.tables.docs_fts?.rebuilt) {
          const { rebuildDocsFts } = await import('../docs/docs-fts.js');
          const result = await rebuildDocsFts(opts.projectRoot ?? dirname(dirname(target)), db.db);
          if (receipt.tables.docs_fts_rows) receipt.tables.docs_fts_rows.rebuilt = true;
          receipt.diagnostics.push(
            `Rebuilt contentless docs_fts from canonical docs: ${result.total} indexed`,
          );
        }
        markSuspect(db.db, scope, syncSetTables(scope));
      } finally {
        db.close();
      }
      phase('migrate');
      const base = Object.fromEntries(
        Object.entries(receipt.tables)
          .filter(([, t]) => !t.rebuilt)
          .map(([table, t]) => [table, Math.max(0, t.snapshot - (t.baseRemoved ?? 0))]),
      );
      const counts = verify(staged, base);
      for (const [table, n] of Object.entries(counts)) {
        receipt.tables[table] ??= {
          snapshot: 0,
          salvaged: 0,
          merged: 0,
          unreadable: 0,
          final: 0,
        };
        receipt.tables[table].final = n;
      }
      receipt.possibleLoss = mayHaveLostRows(receipt, original);
      if (receipt.possibleLoss) receipt.missing = whatMayBeMissing(receipt, opts.projectRoot);
      if (receipt.possibleLoss && opts.openTime && receipt.quarantineDir) {
        // T15933: an ordinary command never replaces a store when rows may be lost.
        for (const s of ['', '-wal', '-shm', '-journal']) rmSync(staged + s, { force: true });
        // @sync-invariant none:local-only local recovery refuses before publishing a staged store image
        throw stopOpens(
          `the store is damaged and a repair may lose rows, so it was not replaced. A repair would give: ${describeStoreRepair(receipt)}`,
        );
      }
      const missingIds = missingTasks(staged, receipt, opts.projectRoot);
      receipt.missingTaskIds = receipt.possibleLoss && missingIds.length === 0 ? null : missingIds;
      const wal = join(work, 'install.wal');
      prepareRepairCommit(staged, original, wal);
      // Validate exactly the bytes that the single rename will make visible,
      // including the original main and SHM, before touching either original.
      const proof = join(scratch, 'commit-proof.db');
      copyRepairOriginals(original, proof);
      // SQLite discards a WAL beside a zero-byte main file, so that one is replaced whole.
      // Its old WAL goes first, or SQLite would replay it over the new image; the copy is quarantined.
      const emptied = statSync(original).size === 0;
      const dropSidecars = (file: string): void => {
        for (const s of ['-wal', '-shm', '-journal']) rmSync(file + s, { force: true });
      };
      if (emptied) dropSidecars(proof);
      copyFileSync(emptied ? staged : wal, emptied ? proof : `${proof}-wal`);
      verify(proof, counts);
      receipt.integrityOK = true;
      phase('validate');
      if (opts.dryRun) {
        finishCheckpoint(proof, counts);
        return receipt;
      }
      await setImmediate();
      assertCommitGuard();
      await assertRepairQuiescent(target, receipt.diagnostics, holderWaitMs);
      assertRepairOriginals(target, receipt.files);
      receipt.commitWalSha256 = repairFileHash(wal);
      receipt.commitMainSha256 = repairFileHash(staged);
      receipt.status = 'checkpoint-pending';
      phase('commit');
      assertCommitGuard();
      if (receipt.restoreIntent !== undefined)
        intentMarker = prepareStoreRestoreIntent(
          target,
          receipt.restoreIntent,
          receipt.commitMainSha256,
          receipt.commitWalSha256,
        );
      if (receipt.possibleLoss && receipt.quarantineDir)
        writeStoreDamageNotice({
          target,
          state: 'possible-loss',
          message: describeStoreRepair(receipt),
          quarantineDir: receipt.quarantineDir,
        });
      if (emptied) {
        // The installed WAL image is the same store; publish its main file instead.
        const image = join(work, 'install.db');
        copyFileSync(staged, image);
        repairFsync(image);
        dropSidecars(target);
        renameSync(image, target);
      } else commitRepairImage(wal, target);
      committed = true;
      if (process.platform !== 'win32') repairFsync(dirname(target));
      finishCheckpoint(target, counts);
      return receipt;
    } catch (error) {
      const cause = error instanceof Error ? error : new Error(String(error));
      if (committed && checkpointed) {
        receipt.status = 'repaired';
        receipt.diagnostics.push(`Repair checkpointed; receipt finalization: ${cause.message}`);
        return receipt;
      }
      if (committed) {
        receipt.status = 'checkpoint-pending';
        receipt.integrityOK = false;
        receipt.diagnostics.push(`Repair image committed; checkpoint pending: ${cause.message}`);
        receiptFile(receipt);
        if (cause instanceof CleoError && cause.codeName === 'E_STORE_IN_USE') throw cause;
        // @sync-invariant none:local-only success requires verifying the checkpointed main image
        throw storeCorruptError(target, cause);
      }
      receipt.status = 'failed';
      receipt.diagnostics.push(cause.message);
      receiptFile(receipt);
      if (cause instanceof CleoError && cause.codeName === 'E_STORE_IN_USE') throw cause;
      // @sync-invariant none:local-only local recovery refuses before publishing a staged store image
      throw storeCorruptError(target, cause);
    }
  };
  try {
    if (opts.dryRun) return await execute();
    if (scope === 'project') {
      const { assertOwnerStoreRewriteConfirmed } = await import('./worktree-isolation-guard.js');
      assertOwnerStoreRewriteConfirmed('doctor repair-store', target, opts);
    }
    const { FIRST_OPEN_LOCK_SUFFIX } = await import('./sqlite.js');
    const compromise = lockCompromiseTracker();
    return await withLock(
      `${target}${FIRST_OPEN_LOCK_SUFFIX}`,
      async () => {
        const marker = holdRestoreMarker(target, 'restore');
        assertCommitGuard = (): void => {
          if (!marker.intact() || compromise.reason())
            // @sync-invariant none:local-only local recovery refuses before publishing a staged store image
            throw new Error(
              'Repair lost its first-open lock or restore marker; no commit is permitted',
            );
        };
        try {
          const result = await execute();
          if (compromise.reason())
            result.diagnostics.push(`first-open lock: ${compromise.reason()}`);
          return result;
        } finally {
          marker.release();
        }
      },
      { retries: 20, onCompromised: compromise.onCompromised },
    );
  } catch (error) {
    if (error instanceof CleoError) throw error;
    // @sync-invariant none:local-only local recovery refuses before publishing a staged store image
    throw storeCorruptError(target, error instanceof Error ? error : new Error(String(error)));
  } finally {
    releaseScratch(scratch);
  }
}

/** Disposable-copy integrity inspection used by doctor and recovery. */
export { inspectStoreIntegrity } from './repair-store-files.js';
