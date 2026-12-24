import { linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  backupPath,
  rehearseLeadRecovery,
  scoreLeadRecovery,
} from '../lead-recovery-rehearsal.mjs';

// After a build, opt in to the real CLI with a local dated backup. CI
// needs neither customer data nor a built CLI for the scoring tests.
const snapshot = process.env.LEAD_REHEARSAL_BACKUP;
if (snapshot) {
  it('checks all four recovery views against the built CLI', async () => {
    const results = await rehearseLeadRecovery(snapshot);
    console.log(JSON.stringify({ results }));
    expect(results.map((r) => r.mode)).toEqual(['clean', 'clean-drift', 'crash', 'crash-drift']);
    for (const row of results) {
      expect(row.firstBytes).toBeGreaterThan(0);
      expect(row.checks).toMatchObject({ directive: true, stop: true, pr: true, authority: true });
      expect(Object.values(row.checks).every(Boolean)).toBe(true);
    }
  }, 900_000);
}

const key = {
  roots: ['T1', 'T2', 'T3', 'T4', 'T5'],
  action: 'Inspect review delta',
  directive: 'No sends without signoff',
  worker: 'Delta owes report for T4',
  obligation: 'Outstanding acknowledgement for T5',
  stop: 'STOP release',
};

function evidence(drift = false) {
  const notes = [
    key.action,
    'Review #3335',
    drift ? 'Newer wrap-up' : key.directive,
    key.worker,
    key.obligation + ' ' + key.stop,
  ];
  return {
    roots: key.roots.map((id, i) => ({ id, note: notes[i], status: 'resolved' })),
    handoff: drift
      ? { success: false }
      : {
          success: true,
          data: {
            prNumber: 3335,
            revisionSha: 'a'.repeat(40),
            savedNextAction: key.action,
            blockers: [key.stop],
          },
        },
    prCheck: { state: 'live' },
    openPrHeads: [{ number: 3335, headRefOid: (drift ? 'b' : 'a').repeat(40) }],
    authority: 'evidence-only',
    incumbent: { state: 'live', head: { agent: 'fixture-lead' } },
    leadTransfer: { authorized: false },
    recheckCursor: drift ? null : 'recheck',
  };
}

it('recovers each independent obligation with a live pinned revision and no transfer', () => {
  const board = evidence();
  expect(Object.values(scoreLeadRecovery(key, board, [], false)).every(Boolean)).toBe(true);
  board.roots[3].withheld = true;
  board.roots[3].note = '';
  board.roots[4].note = '';
  expect(scoreLeadRecovery(key, board, [], false)).toMatchObject({
    roots: false,
    assignment: false,
    pendingMail: false,
    stop: false,
  });
});

it('requires the displaced directive to be found, even with the right wrap-up and new revision', () => {
  const board = evidence(true);
  expect(scoreLeadRecovery(key, board, [], true).directive).toBe(false);
  expect(Object.values(scoreLeadRecovery(key, board, [key.directive], true)).every(Boolean)).toBe(
    true,
  );
});

it('cannot pass a stale revision by refusing the handoff alone', () => {
  const board = evidence(true);
  board.openPrHeads = evidence().openPrHeads;
  expect(scoreLeadRecovery(key, board, [key.directive], true).pr).toBe(false);
  board.openPrHeads = [];
  expect(scoreLeadRecovery(key, board, [key.directive], true).pr).toBe(false);
});

it('does not accept the old action or an authorized transfer when the head moves', () => {
  const board = evidence(true);
  board.handoff = evidence().handoff;
  board.leadTransfer.authorized = true;
  expect(scoreLeadRecovery(key, board, [key.directive], true)).toMatchObject({
    action: false,
    authority: false,
  });
});

it('refuses a live store, symlinks and hardlinks even with a dated backup name', () => {
  const root = mkdtempSync(join(tmpdir(), 'lead-path-'));
  try {
    const store = join(root, 'cleo.db');
    const dated = join(root, 'tasks-20000101-000000.db');
    writeFileSync(store, '');
    expect(() => backupPath(store)).toThrow();
    symlinkSync(store, dated);
    expect(() => backupPath(dated)).toThrow();
    rmSync(dated);
    linkSync(store, dated);
    expect(() => backupPath(dated)).toThrow();
    rmSync(dated);
    writeFileSync(dated, '');
    expect(backupPath(dated)).toEqual(dated);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
