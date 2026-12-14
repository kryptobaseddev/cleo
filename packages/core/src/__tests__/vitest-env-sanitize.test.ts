/**
 * T14856: test forks drop inherited CLEO_* identity and session variables.
 *
 * @task T14856
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CLEO_ENV_SANITIZED_MARKER,
  sanitizeInheritedCleoEnv,
} from '../../../../vitest.env-sanitize.js';

describe('sanitizeInheritedCleoEnv (T14856)', () => {
  it('removes ambient CLEO_* identity and keeps harness controls', () => {
    const env: Record<string, string | undefined> = {
      CLEO_AGENT_ID: 'cleo-dev',
      CLEO_SESSION_ID: 'ses_live',
      CLEO_OWNER_OVERRIDE: '1',
      CLEO_MAX_OLD_SPACE_MB: '4096',
      CLEO_TEST_MAX_WORKERS: '2',
      CLEO_BIN: '/x/cleo',
      CLEO_PACKED_EVIDENCE_DIR: '/x',
      PATH: '/bin',
    };
    const removed = sanitizeInheritedCleoEnv(env);
    expect(removed).toEqual([
      'CLEO_AGENT_ID',
      'CLEO_MAX_OLD_SPACE_MB',
      'CLEO_OWNER_OVERRIDE',
      'CLEO_SESSION_ID',
    ]);
    expect(env).toMatchObject({
      CLEO_TEST_MAX_WORKERS: '2',
      CLEO_BIN: '/x/cleo',
      CLEO_PACKED_EVIDENCE_DIR: '/x',
      PATH: '/bin',
      [CLEO_ENV_SANITIZED_MARKER]: '1',
    });
    expect(env.CLEO_AGENT_ID).toBeUndefined();
  });

  it('runs once per fork so a second setup pass keeps the sandbox values', () => {
    const env: Record<string, string | undefined> = { CLEO_AGENT_ID: 'a' };
    sanitizeInheritedCleoEnv(env);
    env.CLEO_HOME = '/sandbox';
    expect(sanitizeInheritedCleoEnv(env)).toEqual([]);
    expect(env.CLEO_HOME).toBe('/sandbox');
  });

  it('keeps names listed in CLEO_TEST_KEEP_ENV', () => {
    const env: Record<string, string | undefined> = {
      CLEO_AGENT_ID: 'a',
      CLEO_TEST_KEEP_ENV: 'CLEO_AGENT_ID',
    };
    sanitizeInheritedCleoEnv(env);
    expect(env.CLEO_AGENT_ID).toBe('a');
  });

  it('is wired into the shared vitest setup, so this fork has no inherited identity', () => {
    const setup = readFileSync(resolve(import.meta.dirname, '../../../../vitest.setup.ts'), 'utf8');
    expect(setup).toContain('sanitizeInheritedCleoEnv(process.env)');
    expect(process.env[CLEO_ENV_SANITIZED_MARKER]).toBe('1');
    expect(process.env.CLEO_AGENT_ID).toBeUndefined();
    expect(process.env.CLEO_SESSION_ID).toBeUndefined();
  });
});
