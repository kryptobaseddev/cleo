/** Rescue before merged-worktree removal (T14803). */
import { describe, expect, it } from 'vitest';
import type { PublishRun } from '../publish.js';
import {
  type RescueDeps,
  rescueBranchName,
  rescueHookTimeoutMs,
  rescueUnsavedWork,
} from '../rescue.js';

const ok = (stdout = ''): PublishRun => ({ code: 0, stdout, stderr: '' });

function fake(o: {
  dirty?: string;
  unpushed?: number[];
  push?: PublishRun[];
  email?: string;
  commit?: PublishRun;
}) {
  const calls: string[][] = [];
  const timeouts = new Map<string, number>();
  const unpushed = [...(o.unpushed ?? [0])];
  const pushes = [...(o.push ?? [])];
  const deps: RescueDeps = {
    git: (_c, args, _env, ms) => {
      calls.push(args);
      timeouts.set(args.includes('commit') ? 'commit' : (args[0] ?? ''), ms);
      if (args.includes('commit') && o.commit) return o.commit;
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
  return { deps, calls, timeouts };
}

describe('rescueUnsavedWork (T14803)', () => {
  it('a clean, fully pushed worktree needs no rescue', () => {
    const { deps, calls } = fake({});
    expect(
      rescueUnsavedWork({ worktreePath: '/w', taskId: 'T1', lane: 'VidaPeps', deps }),
    ).toMatchObject({ status: 'clean', committed: false });
    expect(calls.some((a) => a.includes('push') || a.includes('commit'))).toBe(false);
  });

  it('commits uncommitted work (hooks run) and pushes it to rescue/<lane>/<task>, never force', () => {
    const { deps, calls } = fake({ dirty: ' M a.ts\nD  gone.ts\n', unpushed: [1] });
    const res = rescueUnsavedWork({ worktreePath: '/w', taskId: 't9', lane: 'Vida Peps', deps });
    expect(res).toMatchObject({
      status: 'rescued',
      branch: 'rescue/vida-peps/T9',
      committed: true,
      dirtyFiles: ['a.ts', 'gone.ts'],
    });
    // Charter 4b: the project's pre-commit hooks run; the commit is never --no-verify.
    expect(calls.find((a) => a.includes('commit'))).not.toContain('--no-verify');
    expect(calls.some((a) => a.includes('--no-verify') || a.includes('-n'))).toBe(false);
    // Tracked files only: add -u, never add -A (an untracked secret must not be committed).
    expect(calls.find((a) => a[0] === 'add')).toEqual(['add', '-u']);
    expect(
      calls.some((a) => a.includes('-A') || a.includes('--all') || a.join(' ') === 'add .'),
    ).toBe(false);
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

  it('a worktree with an untracked, non-ignored file is refused: nothing committed or pushed, paths named', () => {
    const { deps, calls } = fake({
      dirty: ' M a.ts\n?? .env.local\n?? notes/key.pem\n',
      unpushed: [1],
    });
    let err: unknown;
    try {
      rescueUnsavedWork({ worktreePath: '/w', taskId: 'T10', lane: 'cleo', deps });
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ code: 'E_RESCUE_UNTRACKED' });
    const message = String((err as Error).message);
    expect(message).toContain('.env.local');
    expect(message).toContain('notes/key.pem');
    expect(message).toContain('contents were not read');
    // Only git status ran: no add, commit, push, and no read of any file.
    expect(calls.every((a) => a[0] === 'status')).toBe(true);
  });

  it('a staged new file is refused like an untracked one, and a dry run refuses too', () => {
    const { deps, calls } = fake({ dirty: 'A  staged-secret.txt\n' });
    for (const dryRun of [false, true]) {
      expect(() =>
        rescueUnsavedWork({ worktreePath: '/w', taskId: 'T11', lane: 'cleo', deps, dryRun }),
      ).toThrow(/staged-secret\.txt/);
    }
    expect(calls.some((a) => a[0] === 'add' || a[0] === 'commit' || a.includes('push'))).toBe(
      false,
    );
  });

  it('names at most 20 paths and counts the rest', () => {
    const many = Array.from({ length: 25 }, (_, i) => '?? f' + i + '.txt').join('\n') + '\n';
    const { deps } = fake({ dirty: many });
    expect(() =>
      rescueUnsavedWork({ worktreePath: '/w', taskId: 'T12', lane: 'cleo', deps }),
    ).toThrow(/25 untracked.*\(\+5 more\)/);
  });

  it('reports a push the project hook did not gate', () => {
    const { deps } = fake({
      unpushed: [1],
      push: [
        {
          code: 0,
          stdout: '',
          stderr: 'cleo pre-push: WARNING: push NOT gated by project hooks: timed out',
        },
      ],
    });
    expect(
      rescueUnsavedWork({ worktreePath: '/w', taskId: 'T13', lane: 'cleo', deps }).hookNote,
    ).toMatch(/did not gate/);
  });

  it('uses a fallback identity only when none is configured', () => {
    const { deps, calls } = fake({ dirty: ' M x\n', email: '' });
    rescueUnsavedWork({ worktreePath: '/w', taskId: 'T6', lane: 'cleo', deps });
    expect(calls.find((a) => a.includes('commit'))).toContain('user.email=cleo-rescue@localhost');
    expect(rescueBranchName('', 't7')).toBe('rescue/project/T7');
  });

  it('the commit runs the project hooks bounded by CLEO_RESCUE_HOOK_TIMEOUT (default 30 s)', () => {
    expect(rescueHookTimeoutMs({})).toBe(30_000);
    expect(rescueHookTimeoutMs({ CLEO_RESCUE_HOOK_TIMEOUT: '5' })).toBe(5_000);
    expect(rescueHookTimeoutMs({ CLEO_RESCUE_HOOK_TIMEOUT: 'nope' })).toBe(30_000);
    const { deps, timeouts } = fake({ dirty: ' M a.ts\n', unpushed: [1] });
    rescueUnsavedWork({
      worktreePath: '/w',
      taskId: 'T1',
      lane: 'cleo',
      deps,
      commitTimeoutMs: 7_000,
    });
    expect(timeouts.get('commit')).toBe(7_000);
  });

  it('a pre-commit hook that times out stops the rescue: reported, nothing pushed, never skipped', () => {
    const { deps, calls } = fake({
      dirty: ' M a.ts\n',
      unpushed: [1],
      commit: { code: null, stdout: '', stderr: '' },
    });
    const run = () =>
      rescueUnsavedWork({
        worktreePath: '/w',
        taskId: 'T1',
        lane: 'cleo',
        deps,
        commitTimeoutMs: 2_000,
      });
    expect(run).toThrow(
      /rescue commit timed out after 2s.*CLEO_RESCUE_HOOK_TIMEOUT.*worktree is kept/,
    );
    expect(calls.some((a) => a.includes('push'))).toBe(false);
    expect(calls.some((a) => a.includes('--no-verify'))).toBe(false);
  });

  it('a pre-commit hook that refuses the commit stops the rescue with its message', () => {
    const { deps, calls } = fake({
      dirty: ' M a.ts\n',
      unpushed: [1],
      commit: { code: 1, stdout: '', stderr: 'lint: a.ts has errors' },
    });
    expect(() =>
      rescueUnsavedWork({ worktreePath: '/w', taskId: 'T1', lane: 'cleo', deps }),
    ).toThrow(/pre-commit hook may have refused it.*lint: a.ts has errors/);
    expect(calls.some((a) => a.includes('push'))).toBe(false);
  });
});
