import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// T14909: every group kill (process.kill(-pid, sig) with a real signal) in shipped source must sit
// behind the shared guard. An unguarded one turns an empty read (Number('') === 0) or a stale pid
// into a signal to the runner's own group. Probe signals (0) are harmless and not checked.
const PACKAGES = fileURLToPath(new URL('../../../../', import.meta.url));
const GUARDS = ['canSignalGroup(', 'killProcessGroup(', 'isSignalablePid(', 'isSafeSignalTarget('];
const GROUP_KILL = /process\.kill\(\s*-[^,)]+,\s*[^\s0)]/;

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === '__tests__') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts'))
      out.push(path);
  }
  return out;
}

function unguardedGroupKills(files: string[]): string[] {
  const found: string[] = [];
  for (const file of files) {
    if (file.endsWith('resources/safe-signal.ts')) continue; // the guard itself
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      const code = line.trim();
      if (code.startsWith('*') || code.startsWith('//') || !GROUP_KILL.test(line)) return;
      const window = lines.slice(Math.max(0, i - 30), i + 1).join('\n');
      if (!GUARDS.some((g) => window.includes(g)))
        found.push(file.slice(PACKAGES.length) + ':' + (i + 1));
    });
  }
  return found;
}

describe('no bare process-group kill in shipped source (T14909)', () => {
  it('every process.kill(-pid, signal) sits behind the safe-signal guard', () => {
    const files = readdirSync(PACKAGES)
      .map((p) => join(PACKAGES, p, 'src'))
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

  it('flags a bare group kill and accepts a guarded one (the detector works)', () => {
    expect(GROUP_KILL.test("process.kill(-pgid, 'SIGKILL');")).toBe(true);
    expect(GROUP_KILL.test('process.kill(-pgid, 0);')).toBe(false);
    expect(GROUP_KILL.test("process.kill(pid, 'SIGKILL');")).toBe(false);
  });
});
