/** Rescue before merged-worktree removal (T14803). */
import { describe, expect, it } from 'vitest';
import type { PublishRun } from '../publish.js';
import { type RescueDeps, rescueBranchName, rescueUnsavedWork } from '../rescue.js';

const ok = (stdout = ''): PublishRun => ({ code: 0, stdout, stderr: '' });

function fake(o: { dirty?: string; unpushed?: number[]; push?: PublishRun[]; email?: string }) {
  const calls: string[][] = [];
  const unpushed = [...(o.unpushed ?? [0])];
  const pushes = [...(o.push ?? [])];
  const deps: RescueDeps = {
    git: (_c, args) => {
      calls.push(args);
      if (args[0] === 'status') return ok(o.dirty ?? '');
      if (args[0] === 'rev-list')
        return ok(String(unpushed.length > 1 ? unpushed.shift() : unpushed[0]));
      if (args[0] === 'config') return ok(o.email ?? 'a@b.c');
      if (args[0] === 'rev-parse') return ok('abc1234567');
      if (args.includes('push')) return pushes.shift() ?? ok();
      return ok();
    },
    ghPath: () => '/opt/homebrew/bin/gh',
  };
  return { deps, calls };
}

describe('rescueUnsavedWork (T14803)', () => {
  it('a clean, fully pushed worktree needs no rescue', () => {
    const { deps, calls } = fake({});
    expect(
      rescueUnsavedWork({ worktreePath: '/w', taskId: 'T1', lane: 'VidaPeps', deps }),
    ).toMatchObject({ status: 'clean', committed: false });
    expect(calls.some((a) => a.includes('push') || a.includes('commit'))).toBe(false);
  });

  it('commits uncommitted work (hooks skipped) and pushes it to rescue/<lane>/<task>, never force', () => {
    const { deps, calls } = fake({ dirty: ' M a.ts\n?? new.ts\n', unpushed: [1] });
    const res = rescueUnsavedWork({ worktreePath: '/w', taskId: 't9', lane: 'Vida Peps', deps });
    expect(res).toMatchObject({
      status: 'rescued',
      branch: 'rescue/vida-peps/T9',
      committed: true,
      dirtyFiles: ['a.ts', 'new.ts'],
    });
    expect(calls.find((a) => a.includes('commit'))).toContain('--no-verify');
    const push = calls.find((a) => a.includes('push')) ?? [];
    expect(push.slice(-3)).toEqual(['push', 'origin', 'HEAD:refs/heads/rescue/vida-peps/T9']);
    expect(push.some((a) => a.includes('force') || a.startsWith('+'))).toBe(false);
  });

  it('pushes committed-but-unpushed work', () => {
    const { deps } = fake({ unpushed: [2] });
    expect(
      rescueUnsavedWork({ worktreePath: '/w', taskId: 'T2', lane: 'cleo', deps }),
    ).toMatchObject({ status: 'rescued', committed: false, unpushedCommits: 2 });
  });

  it('a diverged earlier rescue gets a sha-suffixed branch instead of a force-push', () => {
    const { deps } = fake({
      unpushed: [1],
      push: [{ code: 1, stdout: '', stderr: '! [rejected] (non-fast-forward)' }, ok()],
    });
    expect(rescueUnsavedWork({ worktreePath: '/w', taskId: 'T3', lane: 'cleo', deps }).branch).toBe(
      'rescue/cleo/T3-abc1234567',
    );
  });

  it('a failed or timed-out push throws, so the caller keeps the worktree', () => {
    const { deps } = fake({ unpushed: [1], push: [{ code: null, stdout: '', stderr: '' }] });
    expect(() =>
      rescueUnsavedWork({ worktreePath: '/w', taskId: 'T4', lane: 'cleo', deps, timeoutMs: 1000 }),
    ).toThrow(/timed out/);
  });

  it('dry run reports and touches nothing', () => {
    const { deps, calls } = fake({ dirty: ' M a.ts\n', unpushed: [0] });
    expect(
      rescueUnsavedWork({ worktreePath: '/w', taskId: 'T5', lane: 'cleo', deps, dryRun: true }),
    ).toMatchObject({ status: 'would-rescue', branch: 'rescue/cleo/T5' });
    expect(calls.some((a) => a.includes('add') || a.includes('commit') || a.includes('push'))).toBe(
      false,
    );
  });

  it('uses a fallback identity only when none is configured', () => {
    const { deps, calls } = fake({ dirty: '?? x\n', email: '' });
    rescueUnsavedWork({ worktreePath: '/w', taskId: 'T6', lane: 'cleo', deps });
    expect(calls.find((a) => a.includes('commit'))).toContain('user.email=cleo-rescue@localhost');
    expect(rescueBranchName('', 't7')).toBe('rescue/project/T7');
  });
});
