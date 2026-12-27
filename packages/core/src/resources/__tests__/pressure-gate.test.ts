/**
 * Tests for the memory gate (T13127): heavy work is refused while memory is
 * short, with machine-wide hysteresis, and a missing signal never refuses.
 *
 * Coverage:
 *   - evaluateMemoryGate: refuse/resume thresholds on `some` and `full`, no
 *     signal, CPU saturation never refuses
 *   - checkMemoryGate: the latch is shared through a file (a second process
 *     sees the first one's refusal), expires, is cleared on resume, is never
 *     touched by a sample without a signal, and degrades when unwritable
 *   - describeMemoryPressure: darwin readings and Linux PSI in one line
 *   - memoryGateReporter: first notice at once, repeats throttled, resume line
 *
 * @task T13127
 */

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DarwinMemorySignals, ResourceSample } from '../backend.js';
import {
  checkMemoryGate,
  describeMemoryPressure,
  EXTERNAL_PRESSURE_AFTER_MS,
  evaluateMemoryGate,
  externalPressureFix,
  isCriticalMemory,
  isCriticalMemoryForLight,
  LIGHT_PRESSURE_MIN_RECLAIMABLE_BYTES,
  LIGHT_SWAP_EXEMPTION_RECLAIMABLE_BYTES,
  MEMORY_GATE_LATCH_TTL_MS,
  MEMORY_GATE_NOTICE_INTERVAL_MS,
  memoryGateReporter,
  memoryGateWaitingLine,
} from '../pressure-gate.js';

const GIB = 1024 ** 3;

function sampleAt(
  some: number,
  opts: { full?: number; cpu?: number; darwin?: DarwinMemorySignals } = {},
): ResourceSample {
  const line = (v: number) => ({ avg10: v, avg60: v, avg300: v, totalUs: 0 });
  return {
    sampledAtMs: 0,
    pressureAvailable: true,
    memAvailableBytes: 4 * GIB,
    globalPressure: { some: line(some), full: line(opts.full ?? 0) },
    slicePressure: null,
    cpuPressure: opts.cpu === undefined ? null : { some: line(opts.cpu), full: null },
    ...(opts.darwin ? { darwinMemory: opts.darwin } : {}),
    walObservations: [],
  };
}

const NO_SIGNAL: ResourceSample = {
  sampledAtMs: 0,
  pressureAvailable: false,
  memAvailableBytes: null,
  globalPressure: null,
  slicePressure: null,
  walObservations: [],
};

let dir: string;
let latch: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-memory-gate-'));
  latch = join(dir, 'memory-gate.json');
});
afterEach(() => {
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Already writable.
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('evaluateMemoryGate', () => {
  it('refuses above 25 and admits at or below it', () => {
    expect(evaluateMemoryGate(sampleAt(25), false).refuse).toBe(false);
    expect(evaluateMemoryGate(sampleAt(25.1), false).refuse).toBe(true);
  });

  it('once refusing, admits again only at or below 15 (hysteresis)', () => {
    expect(evaluateMemoryGate(sampleAt(20), true).refuse).toBe(true);
    expect(evaluateMemoryGate(sampleAt(15.1), true).refuse).toBe(true);
    expect(evaluateMemoryGate(sampleAt(15), true).refuse).toBe(false);
  });

  it('a full stall refuses above 10 and resumes at or below 5', () => {
    expect(evaluateMemoryGate(sampleAt(0, { full: 10.5 }), false).refuse).toBe(true);
    expect(evaluateMemoryGate(sampleAt(0, { full: 7 }), true).refuse).toBe(true);
    expect(evaluateMemoryGate(sampleAt(0, { full: 5 }), true).refuse).toBe(false);
  });

  it.each([
    { some: 25.01, full: 0, latched: false, reason: 'memory pressure 25.01 is above 25' },
    { some: 0, full: 10.01, latched: false, reason: 'memory full avg10 10.01 is above 10' },
    {
      some: 20,
      full: 0,
      latched: true,
      reason: 'memory pressure 20 is above 15 (resume threshold)',
    },
    {
      some: 0,
      full: 7,
      latched: true,
      reason: 'memory full avg10 7 is above 5 (resume threshold)',
    },
    {
      some: 0,
      full: 12,
      latched: true,
      reason: 'memory full avg10 12 is above 5 (resume threshold)',
    },
  ])('names the crossed threshold: $reason (T14530)', ({ some, full, latched, reason }) => {
    const verdict = evaluateMemoryGate(sampleAt(some, { full }), latched);
    expect(verdict.refuse).toBe(true);
    expect(verdict.reading?.refusalReason).toBe(reason);
    if (!verdict.reading) throw new Error('expected a reading');
    const fix = externalPressureFix({
      topProcesses: [],
      expectedAdmitAt: null,
      waitedMs: 120_000,
      memoryPressure: verdict.reading,
    });
    expect(fix).toContain(reason);
    expect(fix).not.toContain('stayed above');
  });

  it('CPU saturation alone never refuses', () => {
    expect(evaluateMemoryGate(sampleAt(0, { cpu: 95 }), false).refuse).toBe(false);
  });

  it.each([
    1,
    2,
    4,
    null,
  ])('an admitting gate records no refusal reason at kernel level %s', (pressureLevel) => {
    const verdict = evaluateMemoryGate(
      sampleAt(0, {
        darwin: {
          pressureLevel,
          availablePercent: 52,
          compressorBytes: 20.5 * GIB,
          reclaimableBytes: 20.6 * GIB,
          swapUsedBytes: 8.91 * GIB,
          swapTotalBytes: 9 * GIB,
          totalBytes: 48 * GIB,
        },
      }),
      false,
    );
    expect(verdict.refuse).toBe(false);
    expect(verdict.reading?.refusalReason).toBeUndefined();
  });

  it('a sample without a memory signal never refuses, even latched', () => {
    expect(evaluateMemoryGate(NO_SIGNAL, true)).toEqual({ refuse: false, reading: null });
  });

  it('reports the readings and which threshold applied', () => {
    const { reading } = evaluateMemoryGate(sampleAt(31.27, { full: 2 }), true);
    expect(reading).toMatchObject({
      score: 31.3,
      fullStall: 2,
      refuseAbove: 25,
      resumeAtOrBelow: 15,
      latched: true,
      memAvailableBytes: 4 * GIB,
    });
    expect(reading?.summary).toContain('memory PSI some avg10 31.3%');
  });
});

describe('checkMemoryGate (machine-wide latch)', () => {
  it('a refusal is seen by every process: a newcomer in the band waits too', () => {
    const t = 1_000_000;
    expect(checkMemoryGate(sampleAt(30), { path: latch, now: () => t }).refuse).toBe(true);
    expect(JSON.parse(readFileSync(latch, 'utf-8'))).toEqual({ refusing: true, updatedAtMs: t });
    // A different process (same file) at 20: not above 25, but the gate is refusing.
    const later = checkMemoryGate(sampleAt(20), { path: latch, now: () => t + 5_000 });
    expect(later.refuse).toBe(true);
    expect(later.reading?.latched).toBe(true);
  });

  it('resumes at or below 15 and clears the latch for everyone', () => {
    const t = 1_000_000;
    checkMemoryGate(sampleAt(30), { path: latch, now: () => t });
    expect(checkMemoryGate(sampleAt(14), { path: latch, now: () => t + 1 }).refuse).toBe(false);
    expect(JSON.parse(readFileSync(latch, 'utf-8')).refusing).toBe(false);
    expect(checkMemoryGate(sampleAt(20), { path: latch, now: () => t + 2 }).refuse).toBe(false);
  });

  it('does not flap on a series oscillating around the refuse threshold', () => {
    let t = 1_000_000;
    const series = [26, 24, 26, 23, 25.5, 22, 24, 21, 19, 16, 15, 18, 22, 24, 25];
    const verdicts = series.map((v) => {
      t += 1_000;
      return checkMemoryGate(sampleAt(v), { path: latch, now: () => t }).refuse;
    });
    // Refused from the first crossing until it fell to 15, then admitted until it crosses 25 again.
    expect(verdicts).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it('a latch nobody refreshed expires', () => {
    const t = 1_000_000;
    checkMemoryGate(sampleAt(30), { path: latch, now: () => t });
    const stale = checkMemoryGate(sampleAt(20), {
      path: latch,
      now: () => t + MEMORY_GATE_LATCH_TTL_MS,
    });
    expect(stale.refuse).toBe(false);
    expect(JSON.parse(readFileSync(latch, 'utf-8')).refusing).toBe(false);
  });

  it('active waiters keep the latch alive past the TTL', () => {
    let t = 1_000_000;
    checkMemoryGate(sampleAt(30), { path: latch, now: () => t });
    for (let i = 0; i < 10; i++) {
      t += 15_000;
      expect(checkMemoryGate(sampleAt(20), { path: latch, now: () => t }).refuse).toBe(true);
    }
  });

  it('a sample without a signal admits and leaves the latch alone', () => {
    const t = 1_000_000;
    checkMemoryGate(sampleAt(30), { path: latch, now: () => t });
    const before = readFileSync(latch, 'utf-8');
    expect(checkMemoryGate(NO_SIGNAL, { path: latch, now: () => t + 1 })).toEqual({
      refuse: false,
      reading: null,
    });
    expect(readFileSync(latch, 'utf-8')).toBe(before);
  });

  it('a corrupt latch is ignored', () => {
    writeFileSync(latch, '{not json');
    expect(checkMemoryGate(sampleAt(20), { path: latch }).refuse).toBe(false);
  });

  // Root ignores directory permissions and Windows ignores the mode bits: the
  // read-only case cannot be staged there.
  const unstageable = process.getuid?.() === 0 || process.platform === 'win32';
  it.skipIf(unstageable)('an unwritable latch degrades to point evaluation, never a throw', () => {
    chmodSync(dir, 0o500);
    expect(checkMemoryGate(sampleAt(30), { path: latch }).refuse).toBe(true);
    expect(checkMemoryGate(sampleAt(20), { path: latch }).refuse).toBe(false);
    expect(existsSync(latch)).toBe(false);
  });
});

describe('describeMemoryPressure', () => {
  it('names the darwin signals with the numbers', () => {
    const line = describeMemoryPressure(
      sampleAt(43, {
        darwin: {
          pressureLevel: 2,
          availablePercent: 41,
          compressorBytes: 20 * GIB,
          swapUsedBytes: 11.4 * GIB,
          swapTotalBytes: 13 * GIB,
          totalBytes: 48 * GIB,
        },
      }),
    );
    expect(line).toBe(
      'kernel level warning; 59% of RAM wired or compressed; compressor 20.0 GiB; ' +
        'swap 11.4 GiB used of 13.0 GiB (24% of RAM)',
    );
  });

  it('names PSI and available memory elsewhere', () => {
    expect(describeMemoryPressure(sampleAt(31, { full: 4 }))).toBe(
      'memory PSI some avg10 31.0%, full avg10 4.0%; 4.0 GiB available',
    );
    expect(describeMemoryPressure(NO_SIGNAL)).toBe('no memory signal');
  });
});

describe('memoryGateReporter', () => {
  it('notices at once, repeats at most once per interval, and says when it starts', () => {
    const lines: string[] = [];
    let t = 0;
    const r = memoryGateReporter((l) => lines.push(l), 'test run', {
      now: () => t,
      intervalMs: 60_000,
    });
    const reading = evaluateMemoryGate(sampleAt(30), false).reading;
    if (reading === null) throw new Error('expected a reading');
    r.admitted(0, 0); // nothing was reported: nothing to say
    r.waiting(reading, 0);
    t = 30_000;
    r.waiting(reading, 30_000);
    t = 60_000;
    r.waiting(reading, 60_000);
    r.admitted(65_000, 12);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^waiting: memory pressure 30 is above 25: /);
    expect(lines[0]).toContain('The test run starts when pressure falls; waited 0s.');
    // T14282: a wait never advertises a switch that turns admission off.
    expect(lines[0]).not.toContain('CLEO_RESOURCES_MODE');
    expect(lines[1]).toContain('waited 1m 00s');
    expect(lines[2]).toBe(
      'memory pressure fell (now 12) after waiting 1m 05s: admitting the test run.',
    );
  });

  it('the first waiting line already says when the wait gives up (T13965)', () => {
    const lines: string[] = [];
    const r = memoryGateReporter((l) => lines.push(l), 'test run', { now: () => 0 });
    const reading = evaluateMemoryGate(sampleAt(30), false).reading;
    if (reading === null) throw new Error('expected a reading');
    r.waiting(reading, 0, 1_800_000);
    expect(lines[0]).toContain('waited 0s, gives up in 30m 00s.');
  });

  it('the external-pressure remedy names the programs and offers no off switch (T14282)', () => {
    const reading = evaluateMemoryGate(sampleAt(38), false).reading;
    if (reading === null) throw new Error('expected a reading');
    expect(EXTERNAL_PRESSURE_AFTER_MS).toBe(2 * MEMORY_GATE_NOTICE_INTERVAL_MS);
    const fix = externalPressureFix({
      topProcesses: [
        { pid: 4242, command: 'codex', rssBytes: 13 * 1024 ** 3, project: 'axiom-app' },
        { pid: 77, command: 'Google Chrome', rssBytes: 9 * 1024 ** 3 },
      ],
      expectedAdmitAt: null,
      waitedMs: 120_000,
      memoryPressure: reading,
    });
    expect(fix).toContain(
      'memory pressure 38 is above 25; waited 2m 00s while CLEO held nothing: the memory is held outside CLEO by codex pid 4242 13.0 GiB (axiom-app), Google Chrome pid 77 9.0 GiB.',
    );
    expect(fix).toContain('Nothing was started');
    expect(fix).not.toContain('CLEO_RESOURCES_MODE');
    const unlisted = externalPressureFix({
      topProcesses: [],
      expectedAdmitAt: null,
      waitedMs: 120_000,
      memoryPressure: reading,
    });
    expect(unlisted).toContain('processes the memory probe could not list');
    const { refusalReason: _reason, ...legacy } = reading;
    expect(
      externalPressureFix({
        topProcesses: [],
        expectedAdmitAt: null,
        waitedMs: 0,
        memoryPressure: { ...legacy, score: 0 },
      }),
    ).toContain('memory pressure 0, full avg10 0 (refusal criterion not recorded)');
  });

  it('does not attribute a spawn refusal to external processes without a ledger wait (T16009)', () => {
    const reading = evaluateMemoryGate(sampleAt(38), false).reading;
    if (!reading) throw new Error('expected a reading');
    for (const topProcesses of [
      [{ pid: 3862, command: 'esbuild', rssBytes: 4 * GIB, project: 'cleocode' }],
      [],
    ]) {
      const fix = externalPressureFix({
        topProcesses,
        expectedAdmitAt: null,
        waitedMs: 0,
        memoryPressure: reading,
      });
      expect(fix).toContain('memory pressure 38 is above 25');
      expect(fix).toContain(
        topProcesses.length ? 'esbuild pid 3862 4.0 GiB (cleocode)' : 'could not list',
      );
      expect(fix).toContain('ownership unknown');
      expect(fix).toContain('cleo run status');
      expect(fix).not.toMatch(/outside CLEO|held nothing|quit|will not free/);
    }
  });

  it('isCriticalMemory: a full stall, the macOS critical level or nearly full swap (T14206)', () => {
    expect(isCriticalMemory(sampleAt(40))).toBe(false);
    expect(isCriticalMemory(sampleAt(40, { full: 12 }))).toBe(true);
    const darwin = (over: Partial<DarwinMemorySignals>): DarwinMemorySignals => ({
      pressureLevel: 2,
      availablePercent: 20,
      compressorBytes: 0,
      swapUsedBytes: 0,
      swapTotalBytes: 0,
      totalBytes: 64 * GIB,
      ...over,
    });
    expect(isCriticalMemory(sampleAt(40, { darwin: darwin({}) }))).toBe(false);
    expect(isCriticalMemory(sampleAt(40, { darwin: darwin({ pressureLevel: 4 }) }))).toBe(true);
    expect(
      isCriticalMemory(
        sampleAt(40, { darwin: darwin({ swapUsedBytes: 17 * GIB, swapTotalBytes: 18 * GIB }) }),
      ),
    ).toBe(true);
    expect(
      isCriticalMemory(
        sampleAt(40, { darwin: darwin({ swapUsedBytes: 8 * GIB, swapTotalBytes: 18 * GIB }) }),
      ),
    ).toBe(false);
    for (const pressureLevel of [1, null]) {
      expect(
        isCriticalMemory(
          sampleAt(0, {
            darwin: darwin({
              pressureLevel,
              reclaimableBytes: 20.6 * GIB,
              swapUsedBytes: 8.2 * GIB,
              swapTotalBytes: 9 * GIB,
            }),
          }),
        ),
      ).toBe(pressureLevel === null);
    }
    expect(
      isCriticalMemory(
        sampleAt(15, {
          darwin: darwin({ swapUsedBytes: 9 * GIB, swapTotalBytes: 10 * GIB }),
        }),
      ),
    ).toBe(true);
  });

  it('memoryGateWaitingLine includes queue position (position N of M) and aggregated holders (T15243)', () => {
    const reading = evaluateMemoryGate(sampleAt(40), false).reading;
    if (reading === null) throw new Error('expected a reading');
    const withHolders = {
      ...reading,
      topConsumers: {
        sampledAtMs: 0,
        processes: [
          {
            pid: 83406,
            command: 'RobloxStudio',
            footprintBytes: Math.round(9.4 * GIB),
            count: 3,
            pids: [83406, 91990, 87392],
          },
        ],
      },
    };
    const line = memoryGateWaitingLine(withHolders, 'test-run job', 0, 1_800_000, {
      position: 2,
      total: 4,
    });
    expect(line).toContain('position 2 of 4');
    expect(line).toContain('RobloxStudio × 3: 9.4 GiB (pids 83406, 91990, 87392)');
    expect(line).toContain('gives up in 30m 00s');

    const lines: string[] = [];
    const r = memoryGateReporter((l) => lines.push(l), 'test-run job', { now: () => 0 });
    r.waiting(withHolders, 0, 1_800_000, { position: 1, total: 3 });
    expect(lines[0]).toContain('position 1 of 3');

    const fix = externalPressureFix({
      topProcesses: [
        {
          pid: 83406,
          command: 'RobloxStudio',
          rssBytes: Math.round(9.4 * GIB),
          count: 3,
          pids: [83406, 91990, 87392],
        },
      ],
      expectedAdmitAt: null,
      waitedMs: 120_000,
      memoryPressure: withHolders,
    });
    expect(fix).toContain('RobloxStudio × 3: 9.4 GiB (pids 83406, 91990, 87392)');
  });

  it('isCriticalMemoryForLight exempts macOS dynamic swap >=90% at warning when reclaimable >= 4 GiB (T15243, D11296 Q9 Option C)', () => {
    expect(LIGHT_PRESSURE_MIN_RECLAIMABLE_BYTES).toBe(2 * GIB);
    expect(LIGHT_SWAP_EXEMPTION_RECLAIMABLE_BYTES).toBe(4 * GIB);
    const darwin = (over: Partial<DarwinMemorySignals>): DarwinMemorySignals => ({
      pressureLevel: 2,
      availablePercent: 25,
      compressorBytes: 18 * GIB,
      reclaimableBytes: 14 * GIB,
      swapUsedBytes: 7.4 * GIB,
      swapTotalBytes: 8 * GIB,
      totalBytes: 64 * GIB,
      ...over,
    });
    // Swap 92.5% at warning with 14 GiB reclaimable: critical for heavy, NOT critical for --class light.
    const warnHighSwap = sampleAt(40, { darwin: darwin({}) });
    expect(isCriticalMemory(warnHighSwap)).toBe(true);
    expect(isCriticalMemoryForLight(warnHighSwap)).toBe(false);

    // At exactly 4 GiB reclaimable: exempt. Below 4 GiB: still critical for light.
    expect(
      isCriticalMemoryForLight(sampleAt(40, { darwin: darwin({ reclaimableBytes: 4 * GIB }) })),
    ).toBe(false);
    expect(
      isCriticalMemoryForLight(
        sampleAt(40, { darwin: darwin({ reclaimableBytes: Math.round(3.9 * GIB) }) }),
      ),
    ).toBe(true);

    // Kernel critical (level 4) or full stall ALWAYS blocks even --class light.
    expect(isCriticalMemoryForLight(sampleAt(40, { darwin: darwin({ pressureLevel: 4 }) }))).toBe(
      true,
    );
    expect(isCriticalMemoryForLight(sampleAt(40, { full: 12, darwin: darwin({}) }))).toBe(true);
    // Unknown kernel pressure level stays fail-closed.
    expect(
      isCriticalMemoryForLight(sampleAt(40, { darwin: darwin({ pressureLevel: null }) })),
    ).toBe(true);
  });
});
