/**
 * Tests for `.worktreeinclude` (canonical) + `.cleo/worktree-include` (legacy)
 * pattern loading and application.
 *
 * Post-T9982: the reader routes through `@cleocode/worktree-napi`'s
 * `readWorktreeInclude` which uses `ignore::gitignore` for real glob matching.
 *
 * @task T9982
 * @task T1161
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as binding from '../napi-binding.js';
import { applyIncludePatterns, loadWorktreeIncludePatterns } from '../worktree-include.js';

function makeTmpDir(prefix: string): string {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('loadWorktreeIncludePatterns — canonical .worktreeinclude (T9982)', () => {
  it('returns empty array when no include file exists at all', () => {
    const dir = makeTmpDir('no-include');
    const patterns = loadWorktreeIncludePatterns(dir);
    expect(patterns).toEqual([]);
    rmSync(dir, { recursive: true });
  });

  it('parses simple patterns from .worktreeinclude', () => {
    const dir = makeTmpDir('canonical-simple');
    writeFileSync(join(dir, '.worktreeinclude'), 'node_modules/.pnpm\n.env.local\n');
    const patterns = loadWorktreeIncludePatterns(dir);
    expect(patterns).toHaveLength(2);
    expect(patterns[0]).toEqual({ pattern: 'node_modules/.pnpm', negated: false });
    expect(patterns[1]).toEqual({ pattern: '.env.local', negated: false });
    rmSync(dir, { recursive: true });
  });

  it('strips comments and blank lines from .worktreeinclude', () => {
    const dir = makeTmpDir('canonical-comments');
    writeFileSync(
      join(dir, '.worktreeinclude'),
      '# This is a comment\n\nnode_modules/.pnpm\n  \n# Another comment\n.env\n',
    );
    const patterns = loadWorktreeIncludePatterns(dir);
    expect(patterns).toHaveLength(2);
    expect(patterns[0].pattern).toBe('node_modules/.pnpm');
    expect(patterns[1].pattern).toBe('.env');
    rmSync(dir, { recursive: true });
  });

  it('parses negated patterns from .worktreeinclude', () => {
    const dir = makeTmpDir('canonical-negated');
    writeFileSync(join(dir, '.worktreeinclude'), 'node_modules\n!node_modules/.cache\n');
    const patterns = loadWorktreeIncludePatterns(dir);
    expect(patterns).toHaveLength(2);
    expect(patterns[0]).toEqual({ pattern: 'node_modules', negated: false });
    expect(patterns[1]).toEqual({ pattern: 'node_modules/.cache', negated: true });
    rmSync(dir, { recursive: true });
  });

  it('prefers .worktreeinclude over legacy .cleo/worktree-include when both exist', () => {
    const dir = makeTmpDir('canonical-vs-legacy');
    // legacy file with one entry
    mkdirSync(join(dir, '.cleo'), { recursive: true });
    writeFileSync(join(dir, '.cleo', 'worktree-include'), 'legacy-only.txt\n');
    // canonical file with a different entry
    writeFileSync(join(dir, '.worktreeinclude'), 'canonical-only.txt\n');

    const patterns = loadWorktreeIncludePatterns(dir);
    expect(patterns).toHaveLength(1);
    expect(patterns[0].pattern).toBe('canonical-only.txt');
    rmSync(dir, { recursive: true });
  });
});

describe('loadWorktreeIncludePatterns — legacy .cleo/worktree-include', () => {
  it('parses simple patterns from legacy path', () => {
    const dir = makeTmpDir('simple-patterns');
    mkdirSync(join(dir, '.cleo'), { recursive: true });
    writeFileSync(join(dir, '.cleo', 'worktree-include'), 'node_modules/.pnpm\n.env.local\n');
    const patterns = loadWorktreeIncludePatterns(dir);
    expect(patterns).toHaveLength(2);
    expect(patterns[0]).toEqual({ pattern: 'node_modules/.pnpm', negated: false });
    expect(patterns[1]).toEqual({ pattern: '.env.local', negated: false });
    rmSync(dir, { recursive: true });
  });

  it('strips comments and blank lines from legacy path', () => {
    const dir = makeTmpDir('comments');
    mkdirSync(join(dir, '.cleo'), { recursive: true });
    writeFileSync(
      join(dir, '.cleo', 'worktree-include'),
      '# This is a comment\n\nnode_modules/.pnpm\n  \n# Another comment\n.env\n',
    );
    const patterns = loadWorktreeIncludePatterns(dir);
    expect(patterns).toHaveLength(2);
    expect(patterns[0].pattern).toBe('node_modules/.pnpm');
    expect(patterns[1].pattern).toBe('.env');
    rmSync(dir, { recursive: true });
  });

  it('parses negated patterns from legacy path', () => {
    const dir = makeTmpDir('negated');
    mkdirSync(join(dir, '.cleo'), { recursive: true });
    writeFileSync(join(dir, '.cleo', 'worktree-include'), 'node_modules\n!node_modules/.cache\n');
    const patterns = loadWorktreeIncludePatterns(dir);
    expect(patterns).toHaveLength(2);
    expect(patterns[0]).toEqual({ pattern: 'node_modules', negated: false });
    expect(patterns[1]).toEqual({ pattern: 'node_modules/.cache', negated: true });
    rmSync(dir, { recursive: true });
  });
});

describe('applyIncludePatterns', () => {
  it('copies matched source paths into the worktree', () => {
    const projectRoot = makeTmpDir('project');
    const worktreePath = makeTmpDir('worktree');

    // Create a file in the project root
    const sourceFile = join(projectRoot, 'shared-config.json');
    writeFileSync(sourceFile, '{}');

    const patterns = [{ pattern: 'shared-config.json', negated: false }];
    const applied = applyIncludePatterns(patterns, projectRoot, worktreePath);

    expect(applied).toHaveLength(1);
    expect(applied[0].pattern).toBe('shared-config.json');
    expect(existsSync(join(worktreePath, 'shared-config.json'))).toBe(true);

    rmSync(projectRoot, { recursive: true });
    rmSync(worktreePath, { recursive: true });
  });

  it('creates parent directory when the pattern is a nested path (T9807 bug fix)', () => {
    // Regression: .vscode/settings.json in .cleo/worktree-include failed with
    // ENOENT because .vscode/ was never created in the worktree. The fix
    // ensures mkdirSync is called on the parent before symlinkSync.
    const projectRoot = makeTmpDir('project-nested');
    const worktreePath = makeTmpDir('worktree-nested');

    // Create .vscode/settings.json in the project root
    mkdirSync(join(projectRoot, '.vscode'), { recursive: true });
    writeFileSync(join(projectRoot, '.vscode', 'settings.json'), '{"editor.tabSize":2}');

    // The worktree does NOT have a .vscode/ dir yet — mimics a fresh git worktree
    expect(existsSync(join(worktreePath, '.vscode'))).toBe(false);

    const patterns = [{ pattern: '.vscode/settings.json', negated: false }];
    const applied = applyIncludePatterns(patterns, projectRoot, worktreePath);

    // The symlink should succeed — parent dir was created automatically
    expect(applied).toHaveLength(1);
    expect(applied[0].pattern).toBe('.vscode/settings.json');
    expect(existsSync(join(worktreePath, '.vscode', 'settings.json'))).toBe(true);
    // The parent dir was created
    expect(existsSync(join(worktreePath, '.vscode'))).toBe(true);

    rmSync(projectRoot, { recursive: true });
    rmSync(worktreePath, { recursive: true });
  });

  it('skips negated patterns (nothing copied)', () => {
    const projectRoot = makeTmpDir('project');
    const worktreePath = makeTmpDir('worktree');

    const sourceFile = join(projectRoot, '.env.production');
    writeFileSync(sourceFile, 'SECRET=x');

    const patterns = [{ pattern: '.env.production', negated: true }];
    const applied = applyIncludePatterns(patterns, projectRoot, worktreePath);

    expect(applied).toHaveLength(0);
    expect(existsSync(join(worktreePath, '.env.production'))).toBe(false);

    rmSync(projectRoot, { recursive: true });
    rmSync(worktreePath, { recursive: true });
  });

  it('skips patterns where source does not exist', () => {
    const projectRoot = makeTmpDir('project');
    const worktreePath = makeTmpDir('worktree');

    const patterns = [{ pattern: 'nonexistent.txt', negated: false }];
    const applied = applyIncludePatterns(patterns, projectRoot, worktreePath);

    expect(applied).toHaveLength(0);

    rmSync(projectRoot, { recursive: true });
    rmSync(worktreePath, { recursive: true });
  });

  it('skips patterns where target already exists in worktree', () => {
    const projectRoot = makeTmpDir('project');
    const worktreePath = makeTmpDir('worktree');

    writeFileSync(join(projectRoot, 'config.json'), '{}');
    writeFileSync(join(worktreePath, 'config.json'), '{"existing":true}');

    const patterns = [{ pattern: 'config.json', negated: false }];
    const applied = applyIncludePatterns(patterns, projectRoot, worktreePath);

    // Should skip because target already exists
    expect(applied).toHaveLength(0);

    rmSync(projectRoot, { recursive: true });
    rmSync(worktreePath, { recursive: true });
  });
});

describe('applyIncludePatterns — native copy path (T12685)', () => {
  // Regression: the module called a bare `require()` from ESM, which threw
  // "require is not defined" on every call, so every worktree fell back to
  // the legacy symlinker. That fallback matches literal paths only, so glob
  // patterns such as `crates/worktree-napi/*.node` copied nothing and a new
  // worktree had no native addon. Runs under a directory with a space, the
  // shape of every macOS CLEO worktree (`~/Library/Application Support/...`).
  it('copies real files (not symlinks) under a spaced path without falling back', () => {
    const base = makeTmpDir('include space');
    const projectRoot = join(base, 'Application Support', 'project');
    const worktreePath = join(base, 'Application Support', 'worktree');
    mkdirSync(join(projectRoot, 'crates', 'addon'), { recursive: true });
    mkdirSync(worktreePath, { recursive: true });
    writeFileSync(join(projectRoot, 'crates', 'addon', 'binding.node'), 'native');

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const patterns = [{ pattern: 'crates/addon/binding.node', negated: false }];
      const applied = applyIncludePatterns(patterns, projectRoot, worktreePath);

      const fallbackWrites = stderrSpy.mock.calls
        .map(([chunk]) => String(chunk))
        .filter((line) => line.includes('falling back'));
      expect(fallbackWrites).toEqual([]);
      expect(applied).toEqual(patterns);
      const target = join(worktreePath, 'crates', 'addon', 'binding.node');
      expect(lstatSync(target).isSymbolicLink()).toBe(false);
      expect(readFileSync(target, 'utf-8')).toBe('native');
    } finally {
      stderrSpy.mockRestore();
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('ordered worktree exclusions (T16901)', () => {
  it.each(['binding', 'fallback'])('copies allowed leaves only via %s', (mode) => {
    const base = makeTmpDir('worktree-exclusions');
    const src = join(base, 'source');
    const dst = join(base, 'worktree');
    const apply = vi.spyOn(binding, 'applyInclude');
    if (mode === 'fallback')
      apply.mockImplementation(() => {
        throw new Error('synthetic loader failure');
      });
    try {
      mkdirSync(join(src, 'shared', 'private'), { recursive: true });
      mkdirSync(join(dst, 'shared'), { recursive: true });
      writeFileSync(join(src, 'shared', 'public.txt'), 'permitted');
      writeFileSync(join(src, 'shared', 'private', 'record.txt'), 'omit');
      writeFileSync(join(src, 'shared', '.local'), 'omit');
      writeFileSync(join(src, 'shared', 'keep.local'), 'allowed again');
      writeFileSync(join(src, 'shared', 'existing.txt'), 'source');
      writeFileSync(join(dst, 'shared', 'existing.txt'), 'unchanged');
      writeFileSync(
        join(src, '.worktreeinclude'),
        'shared/**\n!private/\n!*.local\nshared/keep.local\n',
      );
      applyIncludePatterns(loadWorktreeIncludePatterns(src), src, dst);
      expect(apply).toHaveBeenCalledOnce();
      expect(apply.mock.calls[0]?.[0]).toEqual(
        expect.arrayContaining([
          { pattern: 'private/', isNegation: true },
          { pattern: '*.local', isNegation: true },
        ]),
      );
      expect(readFileSync(join(dst, 'shared', 'public.txt'), 'utf8')).toBe('permitted');
      expect(readFileSync(join(dst, 'shared', 'keep.local'), 'utf8')).toBe('allowed again');
      expect(readFileSync(join(dst, 'shared', 'existing.txt'), 'utf8')).toBe('unchanged');
      expect(existsSync(join(dst, 'shared', '.local'))).toBe(false);
      expect(existsSync(join(dst, 'shared', 'private'))).toBe(false);
    } finally {
      apply.mockRestore();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it.each(['binding', 'fallback'])('never links a whole selected folder via %s', (mode) => {
    const base = makeTmpDir('worktree-folder');
    const src = join(base, 'source');
    const dst = join(base, 'worktree');
    const apply = vi.spyOn(binding, 'applyInclude');
    if (mode === 'fallback')
      apply.mockImplementation(() => {
        throw new Error('synthetic loader failure');
      });
    try {
      mkdirSync(join(src, 'folder'), { recursive: true });
      mkdirSync(dst);
      writeFileSync(join(src, 'folder', 'one'), 'yes');
      writeFileSync(join(src, 'folder', 'two'), 'no');
      applyIncludePatterns(
        [
          { pattern: 'folder', negated: false },
          { pattern: 'folder/two', negated: true },
        ],
        src,
        dst,
      );
      expect(lstatSync(join(dst, 'folder')).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(dst, 'folder', 'one'), 'utf8')).toBe('yes');
      expect(existsSync(join(dst, 'folder', 'two'))).toBe(false);
    } finally {
      apply.mockRestore();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('never invokes bulk copy for an empty or all-negative list', () => {
    const apply = vi.spyOn(binding, 'applyInclude');
    const base = makeTmpDir('worktree-empty');
    try {
      const dst = join(base, 'destination');
      expect(applyIncludePatterns([], base, dst)).toEqual([]);
      expect(applyIncludePatterns([{ pattern: '*', negated: true }], base, dst)).toEqual([]);
      expect(apply).not.toHaveBeenCalled();
      expect(existsSync(dst)).toBe(false);
    } finally {
      apply.mockRestore();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
