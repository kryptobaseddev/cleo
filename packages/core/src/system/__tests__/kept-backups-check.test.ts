/**
 * `cleo doctor` on backups somebody keeps (T16713): number, size and oldest
 * date, a warning above the limit, and nothing deleted.
 *
 * @task T16713
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { keepBackupSet } from '../../store/backup-sidecar.js';
import { keptBackupsHealthCheck } from '../store-size-check.js';

let root: string;
let dir: string;
const file = 'tasks-20260102-030405.db';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cleo-kept-'));
  dir = join(root, '.cleo', 'backups', 'sqlite');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), Buffer.alloc(3000));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

it('names number, size and oldest date, warns above the limit, and deletes nothing', () => {
  expect(keptBackupsHealthCheck([dir])).toBeNull();
  keepBackupSet(dir, 'session-end-20260102-030405', 'why');
  const calm = keptBackupsHealthCheck([dir], 1_000_000);
  expect(calm).toMatchObject({ name: 'kept_backups', status: 'pass' });
  expect(calm?.message).toMatch(/^1 kept backup/);
  expect(calm?.message).toContain('2026-01-02');
  const full = keptBackupsHealthCheck([dir], 1000);
  expect(full?.status).toBe('warn');
  expect(full?.message).toContain('cleo backup release');
  expect(existsSync(join(dir, file))).toBe(true);
});
