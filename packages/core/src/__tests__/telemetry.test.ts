/**
 * Tests for the telemetry module (T624 — diagnostic feedback loop).
 *
 * Covers:
 *   - Opt-in / opt-out config management
 *   - What a stored event may contain, retention, deletion, no network (T16067)
 *   - recordTelemetryEvent is a no-op when disabled
 *   - buildDiagnosticsReport returns null when disabled
 *   - buildDiagnosticsReport returns correct aggregates when enabled
 *
 * @task T624
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDiagnosticsReport,
  deleteTelemetryEvents,
  disableTelemetry,
  durationClass,
  enableTelemetry,
  exportTelemetryEvents,
  flushTelemetryBuffer,
  getTelemetryDb,
  isTelemetryEnabled,
  loadTelemetryConfig,
  recordTelemetryEvent,
  resetTelemetryBufferState,
  telemetryEvents,
} from '../telemetry/index.js';
import { resetTelemetryDbState } from '../telemetry/sqlite.js';

// ---------------------------------------------------------------------------
// Test setup: redirect CLEO_HOME to a temp directory for isolation
// ---------------------------------------------------------------------------

let tempDir: string;
const origCleoHome = process.env['CLEO_HOME'];

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'cleo-telemetry-test-'));
  process.env['CLEO_HOME'] = tempDir;
  // Reset the DB singleton so each test starts clean
  resetTelemetryDbState();
  // Reset the in-process buffer (T9051) so events from previous tests don't leak
  resetTelemetryBufferState();
});

afterEach(async () => {
  resetTelemetryDbState();
  resetTelemetryBufferState(); // T9051: clear buffer after each test
  await rm(tempDir, { recursive: true, force: true });
  if (origCleoHome !== undefined) {
    process.env['CLEO_HOME'] = origCleoHome;
  } else {
    delete process.env['CLEO_HOME'];
  }
});

// ---------------------------------------------------------------------------
// Config management
// ---------------------------------------------------------------------------

describe('loadTelemetryConfig', () => {
  it('returns disabled config when file does not exist', () => {
    const config = loadTelemetryConfig();
    expect(config).toEqual({ enabled: false });
  });
});

describe('enableTelemetry', () => {
  it('stores the opt-in only, no install id', () => {
    enableTelemetry();
    expect(loadTelemetryConfig()).toEqual({ enabled: true });
  });
});

describe('disableTelemetry', () => {
  it('sets enabled=false', () => {
    enableTelemetry();
    const config = disableTelemetry();
    expect(config.enabled).toBe(false);
  });
});

describe('isTelemetryEnabled', () => {
  it('returns false by default', () => {
    expect(isTelemetryEnabled()).toBe(false);
  });

  it('returns true after enable', () => {
    enableTelemetry();
    expect(isTelemetryEnabled()).toBe(true);
  });

  it('returns false after disable', () => {
    enableTelemetry();
    disableTelemetry();
    expect(isTelemetryEnabled()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Event recording
// ---------------------------------------------------------------------------

describe('recordTelemetryEvent', () => {
  it('is a no-op when telemetry is disabled (no error thrown)', async () => {
    // Ensure disabled
    disableTelemetry();
    await expect(
      recordTelemetryEvent({
        domain: 'tasks',
        gateway: 'query',
        operation: 'show',
        durationMs: 42,
        exitCode: 0,
      }),
    ).resolves.toBeUndefined();
  });

  it('writes an event to the DB when enabled', async () => {
    enableTelemetry();
    await recordTelemetryEvent({
      domain: 'tasks',
      gateway: 'mutate',
      operation: 'add',
      durationMs: 100,
      exitCode: 0,
    });
    await flushTelemetryBuffer(); // T9051: flush buffer before reading DB
    // Verify by building a report
    const report = await buildDiagnosticsReport(1);
    expect(report).not.toBeNull();
    expect(report!.totalEvents).toBeGreaterThanOrEqual(1);
  });
});

describe('local usage metrics (T16067)', () => {
  const event = {
    domain: 'tasks',
    gateway: 'query',
    operation: 'show',
    durationMs: 1234,
    exitCode: 1,
  } as const;

  it('stores only the listed fields, a duration class and our own error codes', async () => {
    enableTelemetry();
    await recordTelemetryEvent({ ...event, errorCode: 'E_NOT_FOUND' });
    await recordTelemetryEvent({ ...event, errorCode: 'ENOENT: /home/someone/secret' });
    await flushTelemetryBuffer();

    const rows = await (await getTelemetryDb()).select().from(telemetryEvents).all();
    expect(rows.map((r) => r.errorCode).sort()).toEqual(['E_NOT_FOUND', 'E_OTHER']);
    expect(rows[0]).toEqual({
      id: expect.any(String),
      anonymousId: '',
      domain: 'tasks',
      gateway: 'query',
      operation: 'show',
      command: 'tasks.show',
      exitCode: 1,
      durationMs: 3000,
      errorCode: expect.any(String),
      version: expect.stringMatching(/^\d+\.\d+\.\d+/),
      os: expect.stringMatching(/^(macos|linux|windows|other)$/),
      timestamp: expect.any(String),
    });
  });

  it('puts a duration on or above a bound into the right class', () => {
    expect([0, 100, 101, 300_000, 9_999_999].map(durationClass)).toEqual([
      100, 100, 300, 300_000, 300_000,
    ]);
  });

  it('drops events older than 90 days when it records a new one', async () => {
    enableTelemetry();
    await recordTelemetryEvent(event);
    await flushTelemetryBuffer();
    const db = await getTelemetryDb();
    const old = new Date(Date.now() - 91 * 86_400_000).toISOString();
    await db.update(telemetryEvents).set({ timestamp: old }).run();

    await recordTelemetryEvent({ ...event, operation: 'list' });
    await flushTelemetryBuffer();
    expect((await exportTelemetryEvents()).map((e) => e.operation)).toEqual(['list']);
  });

  it('deletes every event, also while disabled, and keeps the opt-in state', async () => {
    expect(await deleteTelemetryEvents()).toBe(0);
    enableTelemetry();
    await recordTelemetryEvent(event);
    await flushTelemetryBuffer();
    disableTelemetry();

    expect(await deleteTelemetryEvents()).toBe(1);
    expect(isTelemetryEnabled()).toBe(false);
    enableTelemetry();
    expect(await exportTelemetryEvents()).toEqual([]);
  });

  it('makes no network call', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const connectSpy = vi.spyOn(Socket.prototype, 'connect');
    try {
      enableTelemetry();
      await recordTelemetryEvent(event);
      await flushTelemetryBuffer();
      await buildDiagnosticsReport(1);
      await exportTelemetryEvents();
      await deleteTelemetryEvents();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(connectSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      connectSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Diagnostics report
// ---------------------------------------------------------------------------

describe('buildDiagnosticsReport', () => {
  it('returns null when telemetry is disabled', async () => {
    disableTelemetry();
    const report = await buildDiagnosticsReport(30);
    expect(report).toBeNull();
  });

  it('returns a report with zero events when DB is empty', async () => {
    enableTelemetry();
    const report = await buildDiagnosticsReport(30);
    expect(report).not.toBeNull();
    expect(report!.totalEvents).toBe(0);
    expect(report!.topFailing).toHaveLength(0);
    expect(report!.topSlow).toHaveLength(0);
  });

  it('surfaces high-failure-rate commands in topFailing', async () => {
    enableTelemetry();

    // Record 10 failures and 2 successes for tasks.add
    for (let i = 0; i < 10; i++) {
      await recordTelemetryEvent({
        domain: 'tasks',
        gateway: 'mutate',
        operation: 'add',
        durationMs: 50,
        exitCode: 6,
        errorCode: 'E_VALIDATION',
      });
    }
    for (let i = 0; i < 2; i++) {
      await recordTelemetryEvent({
        domain: 'tasks',
        gateway: 'mutate',
        operation: 'add',
        durationMs: 50,
        exitCode: 0,
      });
    }

    await flushTelemetryBuffer(); // T9051: events buffered — flush before reading
    const report = await buildDiagnosticsReport(1);
    expect(report).not.toBeNull();
    const failing = report!.topFailing.find((c) => c.command === 'tasks.add');
    expect(failing).toBeDefined();
    expect(failing!.failureCount).toBe(10);
    expect(failing!.failureRate).toBeCloseTo(10 / 12);
    expect(failing!.topErrorCode).toBe('E_VALIDATION');
  });

  it('generates BRAIN observation text for failing commands', async () => {
    enableTelemetry();

    // Need at least 5 invocations to appear in topFailing
    for (let i = 0; i < 8; i++) {
      await recordTelemetryEvent({
        domain: 'session',
        gateway: 'mutate',
        operation: 'start',
        durationMs: 200,
        exitCode: i < 7 ? 1 : 0,
        errorCode: i < 7 ? 'E_GENERAL' : null,
      });
    }

    await flushTelemetryBuffer(); // T9051: events buffered — flush before reading
    const report = await buildDiagnosticsReport(1);
    expect(report).not.toBeNull();
    expect(report!.observations.length).toBeGreaterThan(0);
    const obs = report!.observations[0]!;
    expect(obs).toContain('session.start');
    expect(obs).toContain('%');
  });
});
