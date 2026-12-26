import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// T14909: every group kill (process.kill(-pid, sig) with a real signal) in shipped source must be
// controlled by the shared guard for THAT pid. An unguarded one turns an empty read (Number('') === 0)
// or a stale pid into a signal to the runner's own group. Probe signals (0) are harmless and not checked.
// A guard merely present somewhere above the kill is not enough: it must either refuse the pid on an
// earlier line (if (!guard(pid)) return/continue/throw/...) or be the condition of the branch that holds the kill.
const PACKAGES = fileURLToPath(new URL('../../../../', import.meta.url));
const REPO = fileURLToPath(new URL('../../../../../', import.meta.url));
const GUARD =
  /(canSignalGroup|killProcessGroup|isSignalablePid|isSafeSignalTarget)\(\s*([^,)]+?)\s*[,)]/;
const GROUP_KILL = /process\.kill\(\s*-\s*([^,)]+?)\s*,\s*[^\s0)]/;
const SOURCE = /\.(ts|mts|mjs|cjs|js)$/;
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '__tests__',
  'tests',
  'test',
  'coverage',
  'fixtures',
]);

const norm = (s: string): string => s.replace(/\s+/g, '');
const indentOf = (s: string): number => s.length - s.trimStart().length;
const isComment = (s: string): boolean => {
  const t = s.trim();
  return t.startsWith('*') || t.startsWith('//') || t.startsWith('/*');
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (SOURCE.test(name) && !/\.test\.[a-z]+$/.test(name) && !name.endsWith('.d.ts'))
      out.push(path);
  }
  return out;
}

/** Whether the kill on line k, targeting pid expression target, is controlled by the guard. */
function killIsGuarded(lines: string[], k: number, target: string): boolean {
  const killIndent = indentOf(lines[k] ?? '');
  for (let j = k; j >= Math.max(0, k - 40); j--) {
    const line = lines[j] ?? '';
    if (isComment(line)) continue;
    const m = GUARD.exec(line);
    if (!m || norm(m[2] ?? '') !== target) continue;
    if (j === k) return true; // the guard is on the kill line itself
    if (!/\bif\s*\(/.test(line)) continue;
    const negated = new RegExp('!\\s*' + m[1] + '\\s*\\(').test(line);
    if (negated) {
      // if (!guard(pid)) <exit or fallback>: the kill after it only runs when the guard passed.
      const tail = lines.slice(j, Math.min(k + 1, j + 7)).join('\n');
      if (/\b(return|continue|throw|break)\b/.test(tail) || /\}\s*else\b|\belse\b/.test(tail))
        return true;
      continue;
    }
    // if (guard(pid)) { ... kill ... }: the kill must sit inside that block.
    if (indentOf(line) < killIndent) return true;
  }
  return false;
}

export function unguardedGroupKillsInText(text: string, label = ''): string[] {
  const lines = text.split('\n');
  const found: string[] = [];
  lines.forEach((line, i) => {
    if (isComment(line)) return;
    const m = GROUP_KILL.exec(line);
    if (!m) return;
    if (!killIsGuarded(lines, i, norm(m[1] ?? ''))) found.push(label + ':' + (i + 1));
  });
  return found;
}

function unguardedGroupKills(files: string[]): string[] {
  return files
    .filter((f) => !f.endsWith('resources/safe-signal.ts')) // the guard itself
    .flatMap((f) => unguardedGroupKillsInText(readFileSync(f, 'utf8'), f.slice(REPO.length)));
}

describe('no bare process-group kill in shipped source (T14909)', () => {
  it('every process.kill(-pid, signal) is controlled by the safe-signal guard for that pid', () => {
    const files = [...readdirSync(PACKAGES).map((p) => join(PACKAGES, p)), join(REPO, 'scripts')]
      .filter((p) => {
        try {
          return statSync(p).isDirectory();
        } catch {
          return false;
        }
      })
      .flatMap((p) => sourceFiles(p));
    expect(files.length).toBeGreaterThan(100);
    expect(unguardedGroupKills(files)).toEqual([]);
  });

  it('catches a bare kill even when a guard for another call sits within 30 lines above it', () => {
    const bypass = [
      'function reap(pgid: number, other: number): void {',
      '  if (!canSignalGroup(other)) return;',
      '  const unrelated = isSignalablePid(pgid);',
      "  process.kill(-pgid, 'SIGKILL');",
      '}',
    ].join('\n');
    expect(unguardedGroupKillsInText(bypass, 'bypass')).toEqual(['bypass:4']);
    const bare = "process.kill(-pgid, 'SIGKILL');";
    expect(unguardedGroupKillsInText(bare, 'bare')).toEqual(['bare:1']);
  });

  it('accepts a guard that refuses the pid first, a guard that wraps the kill, and ignores probes', () => {
    const refused = ['if (!canSignalGroup(pid)) return;', "process.kill(-pid, 'SIGTERM');"].join(
      '\n',
    );
    const wrapped = ['if (canSignalGroup(pgid)) {', "  process.kill(-pgid, 'SIGKILL');", '}'].join(
      '\n',
    );
    const elseBranch = [
      'if (process.platform === "win32" || !canSignalGroup(child.pid)) child.kill("SIGKILL");',
      "else process.kill(-child.pid, 'SIGKILL');",
    ].join('\n');
    expect(unguardedGroupKillsInText(refused)).toEqual([]);
    expect(unguardedGroupKillsInText(wrapped)).toEqual([]);
    expect(unguardedGroupKillsInText(elseBranch)).toEqual([]);
    expect(GROUP_KILL.test('process.kill(-pgid, 0);')).toBe(false);
    expect(GROUP_KILL.test("process.kill(pid, 'SIGKILL');")).toBe(false);
  });
});
