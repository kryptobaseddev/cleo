import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface StoreChild {
  readonly script: string;
  readonly env: NodeJS.ProcessEnv;
}

const BARRIER = `
  const waitForGo = () => new Promise((go) => {
    const tick = () => require('node:fs').existsSync(process.env.GO_FILE) ? go() : setTimeout(tick, 2);
    process.send('ready');
    process.disconnect();
    tick();
  });
`;

/**
 * Warm one store connection at a time, then release every child on the same file.
 * Each script calls waitForGo() after its cold-open writes and before the operation under test.
 * @returns Each child's stdout in input order.
 */
export async function runRacingChildren(
  children: readonly StoreChild[],
  workDir: string,
): Promise<string[]> {
  mkdirSync(workDir, { recursive: true });
  const goFile = join(workDir, 'go');
  const processes: ChildProcess[] = [];
  const results: Promise<string>[] = [];
  try {
    for (const { script, env } of children) {
      const child = spawn(process.execPath, ['-e', BARRIER + script], {
        cwd: workDir,
        env: { ...env, GO_FILE: goFile },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        timeout: 60_000,
      });
      processes.push(child);
      const done = new Promise<string>((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
          stdout += chunk;
        });
        child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
          stderr += chunk;
        });
        child.once('error', reject);
        child.once('close', (code, signal) => {
          if (code === 0) resolve(stdout);
          else reject(new Error(`child failed (${signal ?? code}): ${stderr}`));
        });
      });
      results.push(done);
      await Promise.race([
        new Promise<void>((ready) => child.once('message', () => ready())),
        done.then(() => {
          throw new Error('child exited before its start barrier');
        }),
      ]);
    }
    writeFileSync(goFile, '');
    return await Promise.all(results);
  } finally {
    for (const child of processes) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await Promise.allSettled(results);
  }
}
