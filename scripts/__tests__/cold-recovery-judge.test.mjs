/** One run of the large cold replay on a runner (T16054 AC3). Not meant for main. */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it('recovers the handoff, holds, claim and board from 4096 tasks and 16000 observations', () => {
  const root = resolve(import.meta.dirname, '../..');
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(VITEST|NODE_ENV|CLEO_)/.test(name)),
  );
  const run = spawnSync(
    process.execPath,
    [resolve(root, 'scripts/bench/cold-recovery.mjs'), resolve(root, 'packages/cleo')],
    { cwd: root, env, encoding: 'utf8', timeout: 2_400_000, maxBuffer: 64 * 1024 * 1024 },
  );
  console.log(run.stdout, run.stderr.slice(-3000));
  const result = JSON.parse(run.stdout.trim().split('\n').at(-1));
  expect(result).toMatchObject({ success: true, counts: { tasks: 4096, observations: 16000 } });
  expect(result).toMatchObject({ actions: 1, holds: 2, assignments: 1 });
}, 2_500_000);
