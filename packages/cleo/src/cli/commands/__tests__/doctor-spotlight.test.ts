/**
 * Thin CLI handler tests for `cleo doctor spotlight` (T15350).
 *
 * Core's `auditSpotlight` is mocked so this runs identically on Linux CI and macOS.
 *
 * @task T15350
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spotlight = vi.hoisted(() => ({
  auditSpotlight: vi.fn(),
  DEFAULT_SPOTLIGHT_TIMEOUT_MS: 20_000,
  formatSpotlightCountSummary: vi.fn(
    (entry: {
      indexedCount: number | null;
      countTimedOut: boolean;
      countTimeoutMs: number;
      scopedFolderCount: number | null;
      mdlsIndexed: number;
      mdlsSampled: number;
    }) => {
      if (entry.indexedCount !== null && entry.indexedCount > 0) {
        return `${entry.indexedCount.toLocaleString('en-US')} indexed entries`;
      }
      if (entry.countTimedOut) {
        return `too large to count in ${Math.round(entry.countTimeoutMs / 1000)}s`;
      }
      return `indexed, count unknown (${entry.mdlsIndexed}/${entry.mdlsSampled} mdls samples indexed)`;
    },
  ),
}));
const renderers = vi.hoisted(() => ({ cliOutput: vi.fn() }));

vi.mock('@cleocode/core/doctor/spotlight.js', () => spotlight);
vi.mock('../../renderers/index.js', () => renderers);

import { doctorSpotlightCommand } from '../doctor-spotlight.js';

type Run = (ctx: { args: Record<string, unknown> }) => Promise<void>;
const run = (args: Record<string, unknown> = {}) =>
  (doctorSpotlightCommand as unknown as { run: Run }).run({ args });

beforeEach(() => {
  process.exitCode = undefined;
});

afterEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
});

describe('cleo doctor spotlight', () => {
  it('declares a complete, untruncated meta.description without trailing whitespace', () => {
    const meta = (doctorSpotlightCommand as unknown as { meta: { description: string } }).meta;
    expect(meta.description).not.toMatch(/\s$/);
    expect(meta.description).toContain('mds CPU/RSS');
    expect(meta.description).toContain('read-only remedies');
  });

  it('emits the report and exits 1 when macOS Spotlight indexes monitored paths', async () => {
    const report = {
      supported: true,
      platform: 'darwin',
      ok: false,
      mdsSummary: {
        processCount: 2,
        totalCpuPercent: 66,
        totalRssBytes: 1_100_000_000,
        totalRssMib: 1049,
      },
      summary: {
        checked: 4,
        indexed: 1,
        clean: 3,
        missing: 0,
        unknown: 0,
        timedOut: 0,
        totalIndexedEntries: 434_606,
      },
      paths: [],
    };
    spotlight.auditSpotlight.mockResolvedValue(report);

    await run({ timeout: '10' });

    expect(spotlight.auditSpotlight).toHaveBeenCalledWith({ timeoutMs: 10_000 });
    expect(renderers.cliOutput).toHaveBeenCalledWith(
      report,
      expect.objectContaining({
        command: 'doctor',
        operation: 'doctor.spotlight.run',
        message: expect.stringContaining('434,606'),
      }),
    );
    expect(process.exitCode).toBe(1);
  });

  it('reports count unknown (never 0 measured entries) when mdls flagged an indexed path with unknown count', async () => {
    const report = {
      supported: true,
      platform: 'darwin',
      ok: false,
      mdsSummary: {
        processCount: 1,
        totalCpuPercent: 1,
        totalRssBytes: 100_000_000,
        totalRssMib: 95,
      },
      summary: {
        checked: 1,
        indexed: 1,
        clean: 0,
        missing: 0,
        unknown: 0,
        timedOut: 0,
        totalIndexedEntries: 0,
      },
      paths: [
        {
          indexed: true,
          indexedCount: null,
          countTimedOut: false,
          countTimeoutMs: 20_000,
          scopedFolderCount: null,
          mdlsIndexed: 2,
          mdlsSampled: 3,
        },
      ],
    };
    spotlight.auditSpotlight.mockResolvedValue(report);

    await run();

    const msg = (renderers.cliOutput.mock.calls[0]?.[1] as { message: string }).message;
    expect(msg).toContain('indexed, count unknown');
    expect(msg).not.toContain('0 measured entries');
    expect(process.exitCode).toBe(1);
  });

  it('reports incomplete and exits 1 when probes are unknown with zero indexed paths', async () => {
    const report = {
      supported: true,
      platform: 'darwin',
      ok: false,
      mdsSummary: { processCount: 0, totalCpuPercent: 0, totalRssBytes: 0, totalRssMib: 0 },
      summary: {
        checked: 3,
        indexed: 0,
        clean: 0,
        missing: 0,
        unknown: 3,
        timedOut: 0,
        totalIndexedEntries: 0,
      },
      paths: [],
    };
    spotlight.auditSpotlight.mockResolvedValue(report);

    await run();

    const msg = (renderers.cliOutput.mock.calls[0]?.[1] as { message: string }).message;
    expect(msg).toContain('incomplete');
    expect(msg).toContain('3 of 3 path(s) unknown');
    expect(msg).not.toContain('clean');
    expect(process.exitCode).toBe(1);
  });

  it('exits 0 when all paths are clean', async () => {
    const report = {
      supported: true,
      platform: 'darwin',
      ok: true,
      mdsSummary: {
        processCount: 2,
        totalCpuPercent: 0.5,
        totalRssBytes: 100_000_000,
        totalRssMib: 95,
      },
      summary: {
        checked: 4,
        indexed: 0,
        clean: 4,
        missing: 0,
        unknown: 0,
        timedOut: 0,
        totalIndexedEntries: 0,
      },
      paths: [],
    };
    spotlight.auditSpotlight.mockResolvedValue(report);

    await run();

    expect(spotlight.auditSpotlight).toHaveBeenCalledWith({ timeoutMs: 20_000 });
    expect(process.exitCode).toBeUndefined();
  });

  it('exits 0 and reports supported: false on non-macOS platforms', async () => {
    const report = {
      supported: false,
      platform: 'linux',
      reason: 'macOS Spotlight only',
      ok: true,
      mdsSummary: { processCount: 0, totalCpuPercent: 0, totalRssBytes: 0, totalRssMib: 0 },
      summary: {
        checked: 0,
        indexed: 0,
        clean: 0,
        missing: 0,
        unknown: 0,
        timedOut: 0,
        totalIndexedEntries: 0,
      },
      paths: [],
    };
    spotlight.auditSpotlight.mockResolvedValue(report);

    await run();

    expect(renderers.cliOutput).toHaveBeenCalledWith(
      report,
      expect.objectContaining({
        operation: 'doctor.spotlight.run',
        message: expect.stringContaining('macOS Spotlight only'),
      }),
    );
    expect(process.exitCode).toBeUndefined();
  });
});
