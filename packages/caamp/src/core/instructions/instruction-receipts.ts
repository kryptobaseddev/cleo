/**
 * Backup, receipt and undo for writes to user-global instruction files (T16507).
 *
 * One directory per run, `<cleoHome>/audit/global-instructions/<id>/`, holds
 * `receipt.json` and a byte copy of every file the run changes. Both are on
 * disk before the first file changes. Owner-only, since a harness config can
 * hold keys.
 *
 * Code placed in `packages/caamp/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @task T16507
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type {
  GlobalInstructionReceipt,
  GlobalInstructionUndoFile,
} from '@cleocode/contracts/caamp-markers';
import { writeFileAtomic } from '@cleocode/core/tools/fs.js';
import { getCleoHome } from '@cleocode/paths';
import { withFileLock } from '../fs/atomic.js';
import { sha256 } from './block-proof.js';

const RECEIPT_ID = /^[0-9TZ-]+-[a-f0-9]{8}$/;

/** A file about to change: its text now and after, null for "does not exist". */
export interface PlannedWrite {
  /** Absolute path, symlinks resolved. */
  path: string;
  /** Text on disk when the write was planned. */
  before: string | null;
  /** Text to write, or null to remove the file. */
  after: string | null;
  /** Text moved out of the managed block. */
  movedOut: string[];
}

function receiptRoot(): string {
  return join(getCleoHome(), 'audit', 'global-instructions');
}

async function saveReceipt(receipt: GlobalInstructionReceipt): Promise<void> {
  await writeFileAtomic({
    path: join(receiptRoot(), receipt.id, 'receipt.json'),
    content: `${JSON.stringify(receipt, null, 2)}\n`,
    mode: 0o600,
  });
}

/** The file's text, or null when it does not exist. */
export async function readOrNull(path: string): Promise<string | null> {
  return existsSync(path) ? readFile(path, 'utf8') : null;
}

/** Replace, create or remove a file, keeping the mode of an existing one. */
async function put(path: string, content: string | null): Promise<void> {
  if (content === null) {
    await rm(path, { force: true });
    return;
  }
  const mode = existsSync(path) ? (await stat(path)).mode & 0o777 : undefined;
  await writeFileAtomic({ path, content, ...(mode === undefined ? {} : { mode }) });
}

/**
 * Store the backups and the `intent` receipt of a run.
 *
 * @param writes - Every file the run will change.
 * @param authority - What allowed the run, and when a consent was given.
 * @returns The receipt on disk.
 */
export async function openReceipt(
  writes: PlannedWrite[],
  authority: Pick<GlobalInstructionReceipt, 'authority' | 'consentAt'>,
): Promise<GlobalInstructionReceipt> {
  const at = new Date().toISOString();
  const id = `${at.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const dir = join(receiptRoot(), id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const receipt: GlobalInstructionReceipt = { id, at, ...authority, phase: 'intent', files: [] };
  for (const [index, write] of writes.entries()) {
    const backup = write.before === null ? null : join(dir, `${index}-${basename(write.path)}`);
    if (backup !== null && write.before !== null) {
      await writeFileAtomic({ path: backup, content: write.before, mode: 0o600 });
    }
    receipt.files.push({
      path: write.path,
      backup,
      beforeSha256: write.before === null ? null : sha256(write.before),
      afterSha256: write.after === null ? null : sha256(write.after),
      movedOut: write.movedOut,
    });
  }
  await saveReceipt(receipt);
  return receipt;
}

/** Mark a receipt as completed. */
export async function closeReceipt(receipt: GlobalInstructionReceipt): Promise<void> {
  receipt.phase = 'completed';
  await saveReceipt(receipt);
}

/**
 * Apply one planned write under the file's lock.
 *
 * @throws When the file changed since it was planned: its backup would be stale.
 */
export async function applyWrite(write: PlannedWrite): Promise<void> {
  await withFileLock(write.path, async () => {
    if ((await readOrNull(write.path)) !== write.before) {
      throw new Error('the file changed while it was being refreshed; run the command again');
    }
    await put(write.path, write.after);
  });
}

/**
 * Put every file of one receipt back as it was.
 *
 * @remarks
 * A file that changed after the refresh is kept: undoing it would lose that
 * change. Its backup stays in the receipt directory.
 *
 * @param id - Receipt id, or `last` for the newest.
 * @returns The receipt id and the outcome per file.
 * @throws When no such receipt exists.
 * @example
 * ```typescript
 * const { files } = await undoGlobalInstructions('last');
 * ```
 * @public
 */
export async function undoGlobalInstructions(
  id: string,
): Promise<{ id: string; files: GlobalInstructionUndoFile[] }> {
  const root = receiptRoot();
  const all = existsSync(root)
    ? (await readdir(root)).filter((name) => RECEIPT_ID.test(name)).sort()
    : [];
  const chosen = id === 'last' ? all.at(-1) : all.find((name) => name === id);
  if (chosen === undefined) throw new Error(`no instruction receipt "${id}" under ${root}`);
  const receipt = JSON.parse(
    await readFile(join(root, chosen, 'receipt.json'), 'utf8'),
  ) as GlobalInstructionReceipt;

  const files: GlobalInstructionUndoFile[] = [];
  for (const file of [...receipt.files].reverse()) {
    const backup = file.backup === null ? null : await readFile(file.backup, 'utf8');
    if (backup !== null && sha256(backup) !== file.beforeSha256) {
      throw new Error(`the backup ${file.backup} does not match its receipt`);
    }
    const action = await withFileLock(file.path, async () => {
      const current = await readOrNull(file.path);
      const digest = current === null ? null : sha256(current);
      if (digest === file.beforeSha256) return 'intact' as const;
      if (digest !== file.afterSha256) return 'kept' as const;
      await put(file.path, backup);
      return backup === null ? ('removed' as const) : ('restored' as const);
    });
    files.push({ path: file.path, action });
  }
  return { id: chosen, files };
}
