/**
 * The end of a worker started by each detached adapter reaches `cleo orchestrate worker-exit`
 * (T16366). Real processes: stub CLIs and a stub `cleo` on PATH.
 */

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { AdapterSpawnProvider, SpawnResult } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexSpawnProvider } from '../../codex/spawn.js';
import { GeminiCliSpawnProvider } from '../../gemini-cli/spawn.js';
import { OpenCodeSpawnProvider } from '../../opencode/spawn.js';
import { PiSpawnProvider } from '../../pi/spawn.js';

const ADAPTERS: Array<[cli: string, create: () => AdapterSpawnProvider]> = [
  ['codex', () => new CodexSpawnProvider()],
  ['opencode', () => new OpenCodeSpawnProvider()],
  ['pi', () => new PiSpawnProvider()],
  ['gemini', () => new GeminiCliSpawnProvider()],
];
const INSTANCE = 'fixture-1-abc';

describe.skipIf(process.platform === 'win32')('end of a detached worker (T16366)', () => {
  let dir: string;
  let started: SpawnResult[];

  /** Put a stub executable on the workers' PATH. */
  const stub = (name: string, body: string): void => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  };
  const seen = (name: string): string =>
    existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim() : '';
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const start = async (provider: AdapterSpawnProvider): Promise<SpawnResult> => {
    const result = await provider.spawn({
      taskId: 'T1',
      prompt: 'Do the work.',
      workingDirectory: dir,
      options: { workerInstanceId: INSTANCE, env: { CLEO_SESSION_ID: 'ses_worker' } },
    });
    started.push(result);
    return result;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cleo-tracked-worker-'));
    started = [];
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env['PATH'] ?? ''}`);
    vi.stubEnv('PI_CLI_PATH', undefined);
    vi.stubEnv('CLEO_SESSION_ID', 'ses_lead');
    stub('cleo', `printf '%s' "$*" > "${dir}/exit.tmp"; mv "${dir}/exit.tmp" "${dir}/exit"`);
  });

  afterEach(() => {
    for (const { ownership } of started) {
      try {
        if (ownership?.pgid) process.kill(-ownership.pgid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  describe.each(ADAPTERS)('%s', (cli, create) => {
    it('returns its process and reports a normal end from the worker session', async () => {
      stub(cli, `printf '%s' "$CLEO_SESSION_ID" > "${dir}/session"`);
      const result = await start(create());
      expect(result).toMatchObject({ status: 'running', instanceId: INSTANCE });
      expect(result.ownership?.pid).toBeGreaterThan(1);
      expect(result.ownership?.pgid).toBe(result.ownership?.pid);
      await vi.waitFor(
        () => expect(seen('exit')).toBe(`orchestrate worker-exit --instance ${INSTANCE}`),
        10_000,
      );
      expect(seen('session')).toBe('ses_worker');
    });

    it('reports a failed end', async () => {
      stub(cli, 'exit 3');
      await start(create());
      await vi.waitFor(
        () =>
          expect(seen('exit')).toBe(
            `orchestrate worker-exit --instance ${INSTANCE} --status failed`,
          ),
        10_000,
      );
    });

    it('leaves no process behind when it is ended, so the pid sweep sees it', async () => {
      stub(cli, `echo $$ > "${dir}/pid"; exec sleep 60`);
      const provider = create();
      const result = await start(provider);
      await vi.waitFor(() => expect(Number(seen('pid'))).toBeGreaterThan(1), 10_000);
      await provider.terminate(INSTANCE);
      await vi.waitFor(() => {
        expect(alive(Number(seen('pid')))).toBe(false);
        expect(alive(result.ownership?.pid ?? 0)).toBe(false);
      }, 10_000);
      expect(seen('exit')).toBe('');
    });

    it('fails the start when the CLI is missing', async () => {
      vi.stubEnv('PATH', dir);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const provider = create();
      expect((await start(provider)).status).toBe('failed');
      vi.restoreAllMocks();
    });
  });
});
