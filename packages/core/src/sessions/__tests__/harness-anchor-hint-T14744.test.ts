/**
 * The provider-key harness walk costs one `ps` spawn per `cleo` call once the
 * harness is known (T14744).
 *
 * Proves:
 *  1. A cold walk reads each ancestor once, entry and command line together.
 *  2. With the harness hint the common `cleo` ← `sh -c` ← harness chain reads
 *     ONE row, and anchors exactly where the cold walk did.
 *  3. A stale hint off the chain changes nothing but the read count; a hinted
 *     pid that is the direct parent is read live, and the live row wins.
 *  4. `parseHint` drops a hint started before this boot (a pid reused after a
 *     reboot) and a malformed one.
 *  5. `resolveLiveAnchor` writes the hint (pid, start, program only: never the
 *     command line or the provider key), reuses it, and replaces a pre-boot
 *     hint on the same pid with the fresh row.
 *  6. The live row reader reports the same start time as `readProcessEntry`.
 *
 * @task T14744
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getCleoStateDir } from '@cleocode/paths';
import { describe, expect, it } from 'vitest';
import {
  type ProcessRow,
  parseHint,
  readProcessEntry,
  readProcessRow,
  resolveAncestorHinted,
  resolveLiveAnchor,
} from '../terminal-identity.js';

/** `ps lstart` (UTC) for an epoch time. */
function lstart(ms: number): string {
  const d = new Date(ms);
  const utc = d.toUTCString(); // `Sun, 06 Dec 2026 17:32:57 GMT`
  const time = d.toISOString().slice(11, 19);
  return `${utc.slice(0, 3)} ${utc.slice(8, 11)} ${d.getUTCDate()} ${time} ${d.getUTCFullYear()}`;
}

const NOW = lstart(Date.now() - 60_000);
const OLD = 'Tue Jan 7 10:00:00 2020';

/** A process-table row. */
function row(pid: number, ppid: number, args: string, startedAt = NOW): ProcessRow {
  const command = (args.split(' ')[0] ?? '').split('/').pop() ?? '';
  return { entry: { pid, ppid, startedAt, command }, args };
}

const TABLE: Record<number, ProcessRow> = {
  50: row(50, 1, '/Applications/Orca.app/Contents/MacOS/Orca'),
  100: row(100, 50, 'claude --resume 7f1c-secret-session --dangerously-skip-permissions'),
  1001: row(1001, 100, "/bin/zsh -c 'cleo show T1'"),
};

/** A reader over `table` that counts its reads (one read = one `ps` spawn). */
function counting(table: Record<number, ProcessRow> = TABLE): {
  read: (pid: number) => ProcessRow | null;
  reads: number[];
} {
  const reads: number[] = [];
  return {
    reads,
    read: (pid) => {
      reads.push(pid);
      return table[pid] ?? null;
    },
  };
}

/** The stored hint for the harness of {@link TABLE}. */
function hint100(startedAt = NOW): ProcessRow | null {
  return parseHint({ pid: 100, startedAt, program: 'claude' });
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
    const warm = resolveAncestorHinted(1001, r.read, 'agent-a', hint100());
    expect(r.reads).toEqual([1001]);
    expect(warm?.anchor.entry.pid).toBe(cold?.anchor.entry.pid);
    expect(warm?.anchor.entry.startedAt).toBe(cold?.anchor.entry.startedAt);
    expect(warm?.anchor.program).toBe('claude');
  });

  it('a stale hint off the chain changes nothing but the read count', () => {
    const r = counting();
    const found = resolveAncestorHinted(
      1001,
      r.read,
      null,
      parseHint({ pid: 4242, startedAt: NOW, program: 'claude' }),
    );
    expect(found?.anchor.entry.pid).toBe(100);
    expect(r.reads).toEqual([1001, 100]);
  });

  it('a hinted direct parent is read live; the live start time wins', () => {
    const fresh = lstart(Date.now() - 1000);
    const r = counting({ 100: row(100, 50, 'claude', fresh) });
    const found = resolveAncestorHinted(100, r.read, null, hint100());
    expect(r.reads).toEqual([100]);
    expect(found?.anchor.entry.startedAt).toBe(fresh);
  });
});

describe('parseHint (T14744)', () => {
  it('keeps a hint started in this boot and drops one started before it', () => {
    expect(hint100()?.entry).toEqual({ pid: 100, ppid: 0, startedAt: NOW, command: 'claude' });
    expect(hint100(OLD)).toBeNull();
  });

  it('drops a malformed hint', () => {
    expect(parseHint(null)).toBeNull();
    expect(parseHint({ pid: 1, startedAt: NOW, program: 'claude' })).toBeNull();
    expect(parseHint({ pid: 100, startedAt: 'not a date', program: 'claude' })).toBeNull();
    expect(parseHint({ pid: 100, startedAt: NOW })).toBeNull();
  });
});

describe('resolveLiveAnchor with the hints file (T14744)', () => {
  const hintsFile = (): string => join(getCleoStateDir(), 'harness-anchor-hints.json');

  it('writes a hint without the command line, reuses it, and replaces a pre-boot one', () => {
    const providerKey = `env:CLAUDE_CODE_SESSION_ID=7f1c-secret-session-${process.pid}-${Date.now()}`;

    const cold = counting();
    const first = resolveLiveAnchor(1001, cold.read, null, providerKey);
    expect(cold.reads).toEqual([1001, 100]);
    expect(first?.entry.pid).toBe(100);
    const stored = readFileSync(hintsFile(), 'utf8');
    expect(stored).not.toContain('secret-session');
    expect(stored).not.toContain('--resume');
    const hints = JSON.parse(stored) as Record<string, Record<string, unknown>>;
    const [id, entry] = Object.entries(hints).at(-1) ?? [];
    expect(entry).toEqual({ pid: 100, startedAt: NOW, program: 'claude' });

    const warm = counting();
    expect(resolveLiveAnchor(1001, warm.read, null, providerKey)?.entry.startedAt).toBe(NOW);
    expect(warm.reads).toEqual([1001]);

    // A reboot: the stored harness started before this boot; pid 100 now runs
    // another claude (a resume) with a fresh start time.
    if (!id) throw new Error('no hint written');
    writeFileSync(hintsFile(), JSON.stringify({ ...hints, [id]: { ...entry, startedAt: OLD } }));
    const fresh = lstart(Date.now() - 1000);
    const resumed = counting({ ...TABLE, 100: row(100, 50, 'claude --resume x', fresh) });
    expect(resolveLiveAnchor(1001, resumed.read, null, providerKey)?.entry.startedAt).toBe(fresh);
    expect(resumed.reads).toEqual([1001, 100]);
    const rewritten = JSON.parse(readFileSync(hintsFile(), 'utf8')) as Record<string, unknown>;
    expect(rewritten[id]).toEqual({ pid: 100, startedAt: fresh, program: 'claude' });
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
