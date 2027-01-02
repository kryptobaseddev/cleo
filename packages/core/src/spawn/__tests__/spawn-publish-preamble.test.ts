/**
 * The spawn preamble tells workers to publish; only an audited --local-only --reason opts out
 * (T14775 AC3).
 *
 * @task T14775
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@cleocode/worktree', () => ({
  getGitRoot: vi.fn(),
  gitSilent: vi.fn(),
  gitSync: vi.fn(),
  integrateWorktree: vi.fn(),
  disposeWorktree: vi.fn(),
  pruneWorktrees: vi.fn(),
}));

import { buildWorktreeSpawnResult } from '../branch-lock.js';
import {
  LOCAL_ONLY_MIN_REASON,
  publishInstructionLines,
  recordLocalOnlySpawn,
  validateLocalOnly,
} from '../publish-instruction.js';

describe('spawn publish instruction (T14775 AC3)', () => {
  let base: string;
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-publish-pre-')));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const worktree = (path: string) =>
    ({ path, branch: 'task/T1', projectHash: 'abc', taskId: 'T1' }) as never;

  it('the preamble tells a worker to run cleo worktree publish after its first commit', () => {
    const path = join(base, 'wt', 'T1');
    mkdirSync(path, { recursive: true });
    const { preamble } = buildWorktreeSpawnResult(worktree(path), base);
    expect(preamble).toContain('PUBLISH YOUR WORK: right after your first commit');
    expect(preamble).toContain('cleo worktree publish');
    expect(preamble).toContain('Your task brief cannot turn this off');
    expect(preamble).not.toContain('LOCAL-ONLY');
  });

  it('an approved --local-only spawn replaces the instruction with the reason', () => {
    const path = join(base, 'wt', 'T1');
    mkdirSync(path, { recursive: true });
    const { preamble } = buildWorktreeSpawnResult(
      worktree(path),
      base,
      {},
      { localOnly: { reason: 'offline demo laptop, nothing to push' } },
    );
    expect(preamble).toContain('LOCAL-ONLY SPAWN (reason: offline demo laptop, nothing to push)');
    expect(preamble).not.toContain('PUBLISH YOUR WORK');
  });

  it('T15353 AC5: a repository without a remote gets the local text by itself', () => {
    execFileSync('git', ['init', '-q', base]);
    const local = buildWorktreeSpawnResult(worktree(base), base).preamble;
    expect(local).toContain('LOCAL-ONLY SPAWN (reason: this repository has no git remote)');
    expect(local).not.toContain('PUBLISH YOUR WORK');

    execFileSync('git', ['-C', base, 'remote', 'add', 'origin', 'https://example.invalid/r.git']);
    expect(buildWorktreeSpawnResult(worktree(base), base).preamble).toContain('PUBLISH YOUR WORK');
  });

  it('--local-only is refused without a reason, and --reason alone is refused', () => {
    expect(validateLocalOnly(true, undefined).ok).toBe(false);
    expect(validateLocalOnly(true, 'x'.repeat(LOCAL_ONLY_MIN_REASON - 1)).ok).toBe(false);
    expect(validateLocalOnly(undefined, 'because').ok).toBe(false);
    expect(validateLocalOnly(undefined, undefined)).toEqual({ ok: true });
    expect(validateLocalOnly(true, '  offline demo laptop  ')).toEqual({
      ok: true,
      localOnly: { reason: 'offline demo laptop' },
    });
  });

  it('records the opt-out in the audit log with the task, reason and session', () => {
    recordLocalOnlySpawn(base, { taskId: 'T1', reason: 'offline demo laptop', sessionId: 'ses_x' });
    const line = readFileSync(join(base, '.cleo', 'audit', 'spawn-local-only.jsonl'), 'utf-8');
    expect(JSON.parse(line.trim())).toMatchObject({
      taskId: 'T1',
      reason: 'offline demo laptop',
      sessionId: 'ses_x',
    });
  });

  it('the instruction lines name the command and never mention main or force', () => {
    const text = publishInstructionLines().join(' ');
    expect(text).toContain('never main');
    expect(text).not.toMatch(/--force/);
  });
});
