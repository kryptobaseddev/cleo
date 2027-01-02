/**
 * RULE-3 of scripts/lint-worktree-location.mjs: a shipped text that names
 * another worktree root than the code fails the gate.
 *
 * @task T16744
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';

const SCRIPT = resolve(fileURLToPath(import.meta.url), '../../lint-worktree-location.mjs');
const PLACE = '~/Worktrees.noindex/<project>/<taskId>/';
let root;

const put = (rel, text) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const lint = () =>
  spawnSync('node', [SCRIPT, '--texts', '--root', root], { encoding: 'utf8', stdio: 'pipe' });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wt-texts-'));
  put(
    'packages/paths/src/worktree-paths.ts',
    "export const NOINDEX_WORKTREES_DIR = 'Worktrees.noindex';\n",
  );
  for (const rel of [
    'AGENTS.md',
    'AGENTS-REFERENCE.md',
    'docs/spec/worktree-lifecycle.md',
    'packages/core/templates/CLEO-REFERENCE.md',
    'packages/contracts/src/invariants/adr-070-orchestration.ts',
  ])
    put(rel, `Worktrees go to ${PLACE}\n`);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

it('passes texts that name the current place, and the old one only as legacy', () => {
  put(
    'packages/skills/skills/x/SKILL.md',
    [
      'Legacy root: `<cleoHome>/worktrees/<hash>/`.',
      'Adopt `.claude/worktrees/<sessionId>`; the lock is `<cleoHome>/locks/worktrees/<hash>/<taskId>.lock`.',
      'Git keeps `<admin>/worktrees/<name>/index.lock`; never `.cleo/worktrees/`.',
    ].join('\n'),
  );
  const run = lint();
  expect(run.stderr).toBe('');
  expect(run.status).toBe(0);
});

it.each([
  '`<cleoHome>/worktrees/<projectHash>/<taskId>/`',
  '~/.local/share/cleo/worktrees/<hash>/<task>/',
  '~/Library/Application Support/cleo/worktrees/<hash>/',
  '~/Worktrees/<project>/<taskId>/',
  '~/.cleo/worktrees/<hash>/<taskId>/',
  '~/Worktrees.noindex/<taskId>/',
  '$HOME/wt/worktrees/T1234/',
])('fails a text that names the old root as current: %s', (old) => {
  put('packages/skills/skills/x/SKILL.md', `first\ncd ${old}\n`);
  const run = lint();
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('packages/skills/skills/x/SKILL.md:2');
});

it('fails when the code moves and the texts stay', () => {
  put(
    'packages/paths/src/worktree-paths.ts',
    "export const NOINDEX_WORKTREES_DIR = 'Elsewhere.noindex';\n",
  );
  const run = lint();
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('AGENTS.md does not name ~/Elsewhere.noindex/<project>/<taskId>/');
  // A skill with the name the folder had before fails as well.
  put('packages/skills/skills/x/SKILL.md', `cd ${PLACE}\n`);
  expect(lint().stderr).toContain('packages/skills/skills/x/SKILL.md:1');
});
