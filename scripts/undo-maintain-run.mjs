#!/usr/bin/env node
/**
 * undo-maintain-run.mjs — undo one killed or unwanted BRAIN consolidation from
 * the change journal, without queueing a sync op (T16063).
 *
 * Dry run by default: it plans on a read-only handle and prints the counts and
 * the digest `--apply` needs. The store keeps its schema: it is opened without
 * running migrations.
 *
 *   node scripts/undo-maintain-run.mjs --project <root> --from <seq> --to <seq> [--before <snapshot>]
 *   … --apply --expect <captures> --digest <sha256> --backup <fresh snapshot>
 *   node scripts/undo-maintain-run.mjs --project <root> --redo <receipt.json>
 *
 * --before   snapshot from before the run; needed to reset `prune_candidate`
 * --backup   snapshot taken after the run; must hold the same captures
 *
 * Every mode refuses when CLEO_DIR names another store than --project.
 * `--apply` refuses while sync seal, push or pull is on, while a maintain or
 * dream run holds the store, or when the queue differs from the dry run. It
 * writes the export and the receipt under .cleo/backups/run-undo/ before the
 * first write. A second run finds no captures left and changes nothing.
 *
 * Needs a built core (`packages/core/dist`).
 *
 * @task T16063
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { tryAcquireDreamLock } from '../packages/core/dist/memory/dream-lock.js';
import {
  openCleoDbImmutable,
  openCleoDbSnapshot,
} from '../packages/core/dist/store/open-cleo-db.js';
import {
  applyRunUndo,
  exportRun,
  planRunUndo,
  redoRunUndo,
  runUndoStorePath,
} from '../packages/core/dist/store/sync/undo-run.js';

const { values: args } = parseArgs({
  options: {
    project: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    before: { type: 'string' },
    backup: { type: 'string' },
    expect: { type: 'string' },
    digest: { type: 'string' },
    apply: { type: 'boolean', default: false },
    redo: { type: 'string' },
  },
});

/** Throws, so a held lock is released and the store closed on the way out. */
const fail = (message) => {
  throw new Error(`undo-maintain-run: ${message}`);
};
const print = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
const saveReceipt = (path, receipt) => {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
};
/** Counts and the ids a reader must look at; the full row list goes to the receipt. */
const summary = (plan) => {
  const byTable = (rows) => {
    const n = {};
    for (const r of rows) n[r.tbl] = (n[r.tbl] ?? 0) + 1;
    return n;
  };
  return {
    captures: plan.captures,
    digest: plan.digest,
    restore: byTable(plan.restore),
    reactivate: plan.restore.filter((r) => r.set.invalid_at === 'NULL').length,
    remove: byTable(plan.remove),
    unflag: plan.unflag.length,
    keptColumns: plan.keptColumns,
    keptRows: plan.keptRows,
  };
};

if (!args.project) fail('--project <root> is required');
const root = resolve(args.project);
const dbPath = runUndoStorePath(root);

if (args.redo) {
  const receipt = JSON.parse(readFileSync(args.redo, 'utf8'));
  await locked((db) => {
    const captures = redoRunUndo(db, receipt.plan, receipt.export.path, receipt.export.sha256);
    print({ redone: captures });
  });
} else {
  const range = { fromSeq: Number(args.from), toSeq: Number(args.to) };
  if (!(range.fromSeq > 0 && range.toSeq >= range.fromSeq)) fail('--from and --to are required');
  const before = args.before ? openCleoDbImmutable(resolve(args.before)) : undefined;
  if (!args.apply) {
    const store = openCleoDbSnapshot(dbPath);
    print({ dryRun: true, ...summary(planRunUndo(store.db, range, before?.db)) });
    store.close();
  } else {
    const expect = { captures: Number(args.expect), digest: args.digest ?? '' };
    if (!(expect.captures > 0) || !expect.digest || !args.backup) {
      fail('--apply needs --expect, --digest and --backup');
    }
    await locked((db) => {
      const found = planRunUndo(db, range, before?.db);
      if (found.captures === found.keptSeqs.length) {
        print({ applied: false, reason: 'no capture of the run is left to undo' });
        return;
      }
      const backup = openCleoDbImmutable(resolve(args.backup));
      const held = planRunUndo(backup.db, range);
      const check = backup.db.prepare('PRAGMA quick_check').get();
      backup.close();
      if (held.digest !== expect.digest || check.quick_check !== 'ok') {
        fail('the backup does not hold this run intact; nothing was changed');
      }
      const dir = join(
        root,
        '.cleo',
        'backups',
        'run-undo',
        new Date().toISOString().replace(/[:.]/g, '-'),
      );
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const exportPath = join(dir, 'captures.jsonl.gz');
      const receiptPath = join(dir, 'receipt.json');
      const receipt = {
        version: 1,
        task: 'T16063',
        status: 'started',
        store: dbPath,
        backup: resolve(args.backup),
        export: { path: exportPath, ...exportRun(db, range, exportPath) },
      };
      if (receipt.export.rows !== expect.captures)
        fail('the export is incomplete; nothing was changed');
      const { plan, lockMs } = applyRunUndo(db, {
        range,
        expect,
        before: before?.db,
        onPlan: (p) => saveReceipt(receiptPath, { ...receipt, plan: p }),
      });
      saveReceipt(receiptPath, { ...receipt, status: 'complete', lockMs, plan });
      print({ applied: true, receipt: receiptPath, lockMs, ...summary(plan) });
    });
  }
  before?.close();
}

/** Run `fn` on a writable handle while holding the store's dream lock. */
async function locked(fn) {
  const lock = await tryAcquireDreamLock(root);
  if (!lock) fail('a maintain or dream run holds this store');
  const store = openCleoDbSnapshot(dbPath, { readOnly: false });
  try {
    fn(store.db);
  } finally {
    store.close();
    await lock.release();
  }
}
