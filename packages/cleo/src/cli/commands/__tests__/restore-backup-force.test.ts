/** `cleo restore backup --force` through the real command, on a real store (T16479). */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { captureProjectScope, worktreeScope } from '@cleocode/core/project-scope';
import { createTestDb, type TestDbEnv } from '@cleocode/core/store/__tests__/test-db-helper';
import { resetDbState } from '@cleocode/core/store/sqlite';
import { type CommandDef, renderUsage, runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { restoreCommand } from '../restore.js';

let env: TestDbEnv;
let live: string;
let snap: string;

/** Run the command in the fixture project; its stdout, also when it exits with an error. */
async function run(...flags: string[]): Promise<string> {
  let out = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
  try {
    await worktreeScope.run(captureProjectScope(env.tempDir, undefined), () =>
      runCommand(restoreCommand, { rawArgs: ['backup', '--snapshot', snap, ...flags] }),
    );
  } catch (error) {
    if (!/^exit \d+$/.test(error instanceof Error ? error.message : '')) throw error;
  } finally {
    vi.restoreAllMocks();
  }
  return out;
}

describe.skipIf(process.platform === 'win32')('cleo restore backup --force', () => {
  beforeEach(async () => {
    // /tmp is open to everyone, so the mode of the store decides who may write to it.
    vi.stubEnv('TMPDIR', '/tmp');
    env = await createTestDb();
    live = join(env.cleoDir, 'cleo.db');
    resetDbState();
    const backups = join(env.cleoDir, 'backups', 'sqlite');
    mkdirSync(backups, { recursive: true });
    snap = join(backups, 'snap.db');
    const db = new DatabaseSync(live);
    db.exec(`VACUUM INTO '${snap}'`);
    db.close();
    chmodSync(env.tempDir, 0o755);
    chmodSync(env.cleoDir, 0o755);
    const bytes = readFileSync(live);
    bytes.fill(0x42, 0, 100);
    writeFileSync(live, bytes);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await env.cleanup();
  });

  it('a damaged store that others may write needs it', async () => {
    chmodSync(live, 0o666);
    const refused = await run();
    expect(refused).toContain('E_RESTORE_STORE_BUSY');
    expect(refused).toContain('cannot tell');
    expect(refused).toContain('--force');
    expect(await run('--force')).toContain('"restored":true');
  });

  it('a damaged store with the usual mode does not', async () => {
    chmodSync(live, 0o644);
    expect(await run()).toContain('"restored":true');
  });

  it('is in the help', async () => {
    const children = restoreCommand.subCommands as Record<string, CommandDef>;
    expect(await renderUsage(children['backup'] as CommandDef, restoreCommand)).toContain(
      '--force',
    );
  });
});
