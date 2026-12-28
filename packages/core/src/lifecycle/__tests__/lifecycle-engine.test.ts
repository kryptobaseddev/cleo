/**
 * Lifecycle Engine Tests
 *
 * Tests native TypeScript lifecycle operations.
 *
 * @task T4475
 */

import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeLogger, initLogger } from '@cleocode/core';
import {
  closeDb,
  lifecycleCheck,
  lifecycleGateFail,
  lifecycleGatePass,
  lifecycleHistory,
  lifecyclePrerequisites,
  lifecycleProgress,
  lifecycleReset,
  lifecycleSkip,
  lifecycleStatus,
  resetDbState,
} from '@cleocode/core/internal';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let TEST_ROOT = '';
let RCASD_DIR = '';

describe('Lifecycle Engine', () => {
  beforeEach(() => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    process.env['LIFECYCLE_ENFORCEMENT_MODE'] = 'off';
    resetDbState();
    TEST_ROOT = mkdtempSync(join(tmpdir(), 'cleo-lifecycle-engine-'));
    RCASD_DIR = join(TEST_ROOT, '.cleo', 'rcasd');
    mkdirSync(RCASD_DIR, { recursive: true });
    // validateProjectRoot requires .git/ sibling (legacy-fallback path).
    mkdirSync(join(TEST_ROOT, '.git'), { recursive: true });
    initLogger(join(TEST_ROOT, '.cleo'), {
      level: 'fatal',
      filePath: 'logs/test.log',
      maxFileSize: 1024 * 1024,
      maxFiles: 1,
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    delete process.env['LIFECYCLE_ENFORCEMENT_MODE'];
    await closeLogger();
    closeDb();
    resetDbState();
    if (existsSync(TEST_ROOT)) {
      // Race rm against an 8s timeout — fs.rm can block on macOS/Windows with locked files.
      await Promise.race([
        rm(TEST_ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }).catch(
          () => {},
        ),
        new Promise<void>((resolve) => setTimeout(resolve, 8_000)),
      ]);
    }
  });

  describe('lifecycleStatus', () => {
    it('should return uninitialized status for new epic', async () => {
      const result = await lifecycleStatus('T999', TEST_ROOT);
      expect(result.success).toBe(true);
      expect((result.data as any).initialized).toBe(false);
      expect((result.data as any).nextStage).toBe('research');
    });

    it('should return correct status for initialized epic', async () => {
      await lifecycleProgress('T100', 'research', 'completed', 'done', TEST_ROOT);
      await lifecycleSkip('T100', 'consensus', 'skip', TEST_ROOT);
      const result = await lifecycleStatus('T100', TEST_ROOT);
      expect(result.success).toBe(true);
      expect((result.data as any).initialized).toBe(true);
      expect((result.data as any).currentStage).toBe('consensus');
    });

    it('should return error for missing epicId', async () => {
      const result = await lifecycleStatus('', TEST_ROOT);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_INVALID_INPUT');
    });
  });

  describe('lifecyclePrerequisites', () => {
    it('should return prerequisites for implementation', async () => {
      const result = await lifecyclePrerequisites('implementation', TEST_ROOT);
      expect(result.success).toBe(true);
      const data = result.data as any;
      expect(data.prerequisites).toContain('research');
      expect(data.prerequisites).toContain('specification');
      expect(data.prerequisites).toContain('decomposition');
    });

    it('should return empty prerequisites for research', async () => {
      const result = await lifecyclePrerequisites('research', TEST_ROOT);
      expect(result.success).toBe(true);
      expect((result.data as any).prerequisites).toHaveLength(0);
    });

    it('should return error for invalid stage', async () => {
      const result = await lifecyclePrerequisites('invalid', TEST_ROOT);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBeDefined();
    });
  });

  describe('lifecycleCheck', () => {
    it('should pass when prerequisites are met', async () => {
      await lifecycleProgress('T100', 'research', 'completed', 'done', TEST_ROOT);
      await lifecycleProgress('T100', 'specification', 'completed', 'done', TEST_ROOT);
      await lifecycleProgress('T100', 'decomposition', 'completed', 'done', TEST_ROOT);

      const result = await lifecycleCheck('T100', 'implementation', TEST_ROOT);
      expect(result.success).toBe(true);
      expect((result.data as any).valid).toBe(true);
      expect((result.data as any).missingPrerequisites).toHaveLength(0);
    });

    it('should fail when prerequisites are missing', async () => {
      await lifecycleProgress('T100', 'research', 'completed', 'done', TEST_ROOT);

      const result = await lifecycleCheck('T100', 'implementation', TEST_ROOT);
      expect(result.success).toBe(true);
      expect((result.data as any).valid).toBe(false);
      expect((result.data as any).missingPrerequisites).toContain('specification');
    });
  });

  describe('lifecycleProgress', () => {
    it('should record stage completion', async () => {
      const result = await lifecycleProgress('T200', 'research', 'completed', 'Done', TEST_ROOT);
      expect(result.success).toBe(true);
      expect((result.data as any).recorded).toBe(true);

      const status = await lifecycleStatus('T200', TEST_ROOT);
      expect((status.data as any).currentStage).toBe('research');
    });

    it('should return error for invalid status', async () => {
      const result = await lifecycleProgress('T200', 'research', 'invalid', undefined, TEST_ROOT);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBeDefined();
    });
  });

  describe('lifecycleSkip', () => {
    it('should skip a stage with reason', async () => {
      const result = await lifecycleSkip(
        'T300',
        'consensus',
        'Not needed for this project',
        TEST_ROOT,
      );
      expect(result.success).toBe(true);
      expect((result.data as any).skipped).toBe(true);

      const status = await lifecycleStatus('T300', TEST_ROOT);
      const consensus = (status.data as any).stages.find((s: any) => s.stage === 'consensus');
      expect(consensus.status).toBe('skipped');
    });
  });

  describe('lifecycleReset', () => {
    it('should reset a stage', async () => {
      await lifecycleProgress('T400', 'research', 'completed', 'done', TEST_ROOT);

      const result = await lifecycleReset('T400', 'research', 'Need to redo', TEST_ROOT);
      expect(result.success).toBe(true);
      expect((result.data as any).reset).toBe('pending');

      const status = await lifecycleStatus('T400', TEST_ROOT);
      const research = (status.data as any).stages.find((s: any) => s.stage === 'research');
      expect(research.status).toBe('not_started');
    });

    it('should initialize context on reset for unknown epic', async () => {
      const result = await lifecycleReset('T999', 'research', 'reason', TEST_ROOT);
      expect(result.success).toBe(true);
    });
  });

  it('rejects unknown gate stages before creating any lifecycle state', async () => {
    const gate = 'fixture-quality';
    const pass = await lifecycleGatePass('T501', gate, 'agent-1', undefined, TEST_ROOT);
    const fail = await lifecycleGateFail('T502', gate, 'Missing findings', TEST_ROOT);
    for (const result of [pass, fail]) {
      expect(result.error?.code).toBe('E_INVALID_INPUT');
      expect(result.error?.message).toContain('research-review');
      expect(result.error?.message).not.toMatch(/insert into|params:/i);
    }
    expect(existsSync(join(TEST_ROOT, '.cleo', 'cleo.db'))).toBe(false);
  });

  describe('lifecycleGatePass', () => {
    it('should mark gate as passed', async () => {
      const result = await lifecycleGatePass(
        'T500',
        'research-review',
        'agent-1',
        'Looks good',
        TEST_ROOT,
      );
      expect(result.success).toBe(true);
      expect((result.data as any).status).toBe('passed');
    });
  });

  describe('lifecycleGateFail', () => {
    it('should mark gate as failed', async () => {
      const result = await lifecycleGateFail(
        'T500',
        'research-review',
        'Missing findings',
        TEST_ROOT,
      );
      expect(result.success).toBe(true);
      expect((result.data as any).status).toBe('failed');
    });
  });

  describe('lifecycleHistory', () => {
    it('should return history for epic', async () => {
      await lifecycleProgress('T600', 'research', 'completed', 'done', TEST_ROOT);
      await lifecycleSkip('T600', 'consensus', 'Not needed', TEST_ROOT);

      const result = await lifecycleHistory('T600', TEST_ROOT);
      expect(result.success).toBe(true);
      expect((result.data as any).history).toHaveLength(2);
    });

    it('should return empty history for new epic', async () => {
      const result = await lifecycleHistory('T999', TEST_ROOT);
      expect(result.success).toBe(true);
      expect((result.data as any).history).toHaveLength(0);
    });
  });

  describe('lifecycleProgress gate enforcement', () => {
    it('blocks out-of-order stage transitions in strict mode', async () => {
      process.env['LIFECYCLE_ENFORCEMENT_MODE'] = 'strict';
      try {
        // Try to start 'implementation' without completing prerequisites
        const result = await lifecycleProgress(
          'T700',
          'implementation',
          'in_progress',
          undefined,
          TEST_ROOT,
        );
        expect(result.success).toBe(false);
        expect(result.error?.message).toContain('prerequisites');
      } finally {
        delete process.env['LIFECYCLE_ENFORCEMENT_MODE'];
      }
    });

    it('blocks completing a stage with unmet prerequisites in strict mode', async () => {
      process.env['LIFECYCLE_ENFORCEMENT_MODE'] = 'strict';
      try {
        const result = await lifecycleProgress(
          'T701',
          'implementation',
          'completed',
          undefined,
          TEST_ROOT,
        );
        expect(result.success).toBe(false);
        expect(result.error?.message).toContain('prerequisites');
      } finally {
        delete process.env['LIFECYCLE_ENFORCEMENT_MODE'];
      }
    });

    it('allows stage progression when prerequisites are met', async () => {
      process.env['LIFECYCLE_ENFORCEMENT_MODE'] = 'strict';
      try {
        // 'research' has no prerequisites, should succeed
        const result = await lifecycleProgress(
          'T702',
          'research',
          'completed',
          undefined,
          TEST_ROOT,
        );
        expect(result.success).toBe(true);
      } finally {
        delete process.env['LIFECYCLE_ENFORCEMENT_MODE'];
      }
    });

    it('allows out-of-order transitions in advisory mode', async () => {
      process.env['LIFECYCLE_ENFORCEMENT_MODE'] = 'advisory';
      try {
        const result = await lifecycleProgress(
          'T703',
          'implementation',
          'in_progress',
          undefined,
          TEST_ROOT,
        );
        expect(result.success).toBe(true);
      } finally {
        delete process.env['LIFECYCLE_ENFORCEMENT_MODE'];
      }
    });
  });
});
