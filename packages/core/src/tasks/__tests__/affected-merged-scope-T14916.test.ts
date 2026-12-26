/**
 * `tool:test-affected` on a checkout of origin's default branch after the
 * task's change merged (T14916), through the real verify and complete paths:
 * the run scopes by the task's merged change, and its receipt stops standing
 * once implemented evidence widens that change past the packages it ran.
 *
 * @task T14916
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { resetDbState } from '../../store/sqlite.js';
import { validateGateVerify } from '../../validation/engine-ops.js';
import { addTask } from '../add.js';
import { completeTaskStrict } from '../complete.js';
import { useRealToolRunner } from './real-tool-runner.js';

useRealToolRunner();

let env: TestDbEnv;
let root: string;

function git(dir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf-8' }).trim();
}

/** A workspace package with a source file and a test file. */
function pkg(dir: string, name: string): void {
  mkdirSync(join(root, dir, 'src'), { recursive: true });
  writeFileSync(
    join(root, dir, 'package.json'),
    JSON.stringify({ name, version: '1.0.0', scripts: { test: 'vitest run' } }),
  );
  writeFileSync(join(root, dir, 'src', 'index.ts'), `export const n = '${name}';\n`);
  writeFileSync(join(root, dir, 'src', 'index.test.ts'), "import { n } from './index.js';\n");
}

/** Commit a change to one package on main and push it: a landed commit. */
function land(dir: string): string {
  writeFileSync(join(root, dir, 'src', 'index.ts'), "export const n = 'changed';\n");
  git(root, ['commit', '-q', '-am', `change ${dir}`]);
  git(root, ['push', '-q', 'origin', 'main']);
  return git(root, ['rev-parse', 'HEAD']);
}

beforeEach(async () => {
  env = await createTestDb();
  root = env.tempDir;
  process.env['CLEO_DIR'] = env.cleoDir;
  rmSync(join(root, '.git'), { recursive: true, force: true });
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.name', 'Test']);
  git(root, ['config', 'user.email', 'test@example.com']);
  writeFileSync(join(root, '.gitignore'), '.cleo/\n.cleo-home/\n');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'root', private: true }));
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
  pkg('packages/a', '@x/a');
  pkg('packages/c', '@x/c');
  // The affected command passes only when it is handed exactly @x/a.
  writeFileSync(
    join(env.cleoDir, 'project-context.json'),
    JSON.stringify({
      primaryType: 'node',
      testing: {
        command: 'node -e 0',
        affectedCommand: `node -e "process.exit(process.argv.slice(1).join(',')==='@x/a'?0:3)" {packages}`,
      },
    }),
  );
  writeFileSync(
    join(env.cleoDir, 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false }, acceptance: { mode: 'off' } },
      lifecycle: { mode: 'off' },
      verification: { enabled: true, requiredGates: ['implemented', 'testsPassed'] },
    }),
  );
  git(root, ['add', '.']);
  git(root, ['commit', '-q', '-m', 'init']);
  const origin = `${root}-origin.git`;
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  git(root, ['remote', 'add', 'origin', origin]);
  git(root, ['push', '-q', '-u', 'origin', 'main']);
  git(root, ['remote', 'set-head', 'origin', 'main']);
});

afterEach(async () => {
  delete process.env['CLEO_DIR'];
  resetDbState();
  await env.cleanup();
  rmSync(`${root}-origin.git`, { recursive: true, force: true });
});

describe('T14916: tool:test-affected after the merge is bound to the implementation', () => {
  it('a receipt for package A does not complete a task whose implementation grew to A and C', async () => {
    const { task } = await addTask(
      {
        title: 'Change a and c',
        description: 'a merged change whose evidence grows',
        acceptance: ['a changes', 'c changes'],
        skipContainmentInvariant: true,
      },
      root,
      env.accessor,
    );
    const id = task.id;
    const a = land('packages/a');
    const c = land('packages/c');

    const verify = (gate: string, evidence: string) =>
      validateGateVerify(root, {
        taskId: id,
        gateEvidence: { [gate]: `${evidence};satisfies:${id}#AC1;satisfies:${id}#AC2` },
      });
    const first = await verify('implemented', `commit:${a};files:packages/a/src/index.ts`);
    expect(first.success, JSON.stringify(first)).toBe(true);
    // HEAD is origin/main: the run is scoped by the merged change, A alone.
    const tests = await verify('testsPassed', 'tool:test-affected');
    expect(tests.success, JSON.stringify(tests)).toBe(true);

    // The implementation now names both commits and both files; HEAD is unchanged.
    const widened = await verify(
      'implemented',
      `commit:${a};commit:${c};files:packages/a/src/index.ts,packages/c/src/index.ts`,
    );
    expect(widened.success, JSON.stringify(widened)).toBe(true);

    const completed = await completeTaskStrict(root, id);
    expect(completed.success, JSON.stringify(completed)).toBe(false);
    expect(completed.success ? '' : completed.error.message).toMatch(
      /tool:test-affected ran @x\/a, but the change as now recorded also needs @x\/c/,
    );
    expect((await env.accessor.loadSingleTask(id))?.status).not.toBe('done');
  });
});
