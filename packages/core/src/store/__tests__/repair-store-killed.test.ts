import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { inspectStoreIntegrity, repairStore } from '../repair-store.js';
import { damagedWal, env, hashes, live, loader, values } from './helpers/repair-store-fixture.js';

describe('copy-only whole-store repair', () => {
  it.each([
    'quarantine',
    'diagnose',
    'salvage',
    'merge',
    'migrate',
    'validate',
    'commit',
    'checkpoint',
    'checkpointed',
    'receipt',
  ] as const)('a process killed at %s leaves original bytes or the complete repair, and reruns safely', async (wanted) => {
    damagedWal();
    const before = hashes();
    const module = new URL('../repair-store.ts', import.meta.url).href;
    const reached = join(env.tempDir, 'phase-reached');
    const source = `import {writeFileSync} from 'node:fs';const {repairStore}=await import(${JSON.stringify(module)}); await repairStore({projectRoot:${JSON.stringify(env.tempDir)},cwd:${JSON.stringify(env.tempDir)},onPhase(phase){if(phase===${JSON.stringify(wanted)}){writeFileSync(${JSON.stringify(reached)},phase);process.kill(process.pid,'SIGKILL')}}});`;
    const child = spawn(
      process.execPath,
      ['--import', loader, '--input-type=module', '-e', source],
      { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    let exitCode: number | null = null;
    child.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
    });
    const signal = await new Promise<NodeJS.Signals | null>((resolve, reject) => {
      child.on('error', reject);
      child.once('close', (code, signal) => {
        exitCode = code;
        resolve(signal);
      });
    });
    expect(existsSync(reached), stderr).toBe(true);
    expect(readFileSync(reached, 'utf8')).toBe(wanted);
    if (process.platform === 'win32') expect(exitCode).not.toBe(0);
    else expect(signal, stderr).toBe('SIGKILL');
    if (wanted === 'receipt') expect(values()).toEqual(['base', 'delta', 'wal']);
    else if (wanted === 'checkpoint') {
      const published = hashes();
      expect(published['']).toBe(before['']);
      expect(published['-wal']).not.toBe(before['-wal']);
      expect(published['-shm']).toBe(before['-shm']);
      expect(inspectStoreIntegrity(live).healthy).toBe(true);
    } else if (wanted === 'checkpointed') {
      const mainOnly = join(env.tempDir, 'checkpointed-main.db');
      copyFileSync(live, mainOnly);
      expect(values(mainOnly)).toEqual(['base', 'delta', 'wal']);
    } else expect(hashes()).toEqual(before);
    const result = await repairStore({ projectRoot: env.tempDir, cwd: env.tempDir });
    expect(['healthy', 'repaired']).toContain(result.status);
    if (wanted === 'checkpoint' || wanted === 'checkpointed') {
      expect(result.status).toBe('repaired');
      expect(result.diagnostics).toContainEqual(expect.stringContaining('Resuming the checkpoint'));
      const alone = join(env.tempDir, 'resumed-main.db');
      copyFileSync(live, alone);
      expect(values(alone)).toEqual(['base', 'delta', 'wal']);
    }
    expect(values()).toEqual(['base', 'delta', 'wal']);
    expect((await repairStore({ projectRoot: env.tempDir, cwd: env.tempDir })).status).toBe(
      'healthy',
    );
  }, 60_000);
});
