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
