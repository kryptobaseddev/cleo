/**
 * The provider-key harness walk costs one `ps` spawn per `cleo` call once the
 * harness is known (T14744).
 *
 * Proves:
 *  1. A cold walk reads each ancestor once, entry and command line together.
 *  2. With the harness hint the common `cleo` ← `sh -c` ← harness chain reads
 *     ONE row, and anchors exactly where the cold walk did.
 *  3. A stale hint (a pid off the chain) changes nothing but the read count.
 *  4. The live row reader reports the same start time as `readProcessEntry`,
 *     so hinted keys equal the keys written before T14744.
 *
 * @task T14744
 */

import { describe, expect, it } from 'vitest';
import {
  type ProcessRow,
  readProcessEntry,
  readProcessRow,
  resolveAncestorHinted,
} from '../terminal-identity.js';

/** A process-table row. */
function row(pid: number, ppid: number, args: string): ProcessRow {
  const command = (args.split(' ')[0] ?? '').split('/').pop() ?? '';
  return { entry: { pid, ppid, startedAt: `Sun Dec 6 17:00:00 2026 #${pid}`, command }, args };
}

const TABLE: Record<number, ProcessRow> = {
  50: row(50, 1, '/Applications/Orca.app/Contents/MacOS/Orca'),
  100: row(100, 50, 'claude --dangerously-skip-permissions'),
  1001: row(1001, 100, "/bin/zsh -c 'cleo show T1'"),
};

/** A reader over {@link TABLE} that counts its reads (one read = one `ps` spawn). */
function counting(): { read: (pid: number) => ProcessRow | null; reads: number[] } {
  const reads: number[] = [];
  return {
    reads,
    read: (pid) => {
      reads.push(pid);
      return TABLE[pid] ?? null;
    },
  };
}

describe('resolveAncestorHinted (T14744)', () => {
  it('cold: reads each ancestor once and anchors on the harness', () => {
    const r = counting();
    const found = resolveAncestorHinted(1001, r.read, null, null);
    expect(found?.anchor.type).toBe('harness');
    expect(found?.anchor.program).toBe('claude');
    expect(found?.row).toBe(TABLE[100]);
    expect(r.reads).toEqual([1001, 100]);
  });

  it('warm: one read with the harness hint, same anchor as cold', () => {
    const cold = resolveAncestorHinted(1001, counting().read, null, null);
    const r = counting();
    const warm = resolveAncestorHinted(1001, r.read, 'agent-a', TABLE[100] ?? null);
    expect(r.reads).toEqual([1001]);
    expect(warm?.anchor.entry).toEqual(cold?.anchor.entry);
    expect(warm?.anchor.program).toBe('claude');
  });

  it('a stale hint off the chain changes nothing but the read count', () => {
    const r = counting();
    const found = resolveAncestorHinted(1001, r.read, null, row(4242, 1, 'claude'));
    expect(found?.anchor.entry.pid).toBe(100);
    expect(r.reads).toEqual([1001, 100]);
  });
});

describe.skipIf(process.platform === 'win32')('readProcessRow (T14744)', () => {
  it('reports the start time readProcessEntry reports, in one row', () => {
    const live = readProcessRow(process.pid);
    expect(live?.entry.ppid).toBe(process.ppid);
    expect(live?.entry.startedAt).toBe(readProcessEntry(process.pid)?.startedAt);
    expect(live?.args).toContain('node');
  });
});
