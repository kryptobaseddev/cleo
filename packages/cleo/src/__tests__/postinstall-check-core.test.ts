import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { posix, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT_PATH = resolve(import.meta.dirname, '../../scripts/postinstall-check-core.mjs');

interface PostinstallCheckCoreModule {
  isInsideMonorepo: (
    startDir?: string,
    deps?: {
      dirname?: (p: string) => string;
      join?: (...paths: string[]) => string;
      existsSync?: (p: string) => boolean;
    },
  ) => boolean;
}

async function loadModule(): Promise<PostinstallCheckCoreModule> {
  return (await import(pathToFileURL(SCRIPT_PATH).href)) as PostinstallCheckCoreModule;
}

describe('postinstall-check-core', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('isInsideMonorepo()', () => {
    it('terminates at Windows drive root instead of looping forever (gh#2958)', async () => {
      const { isInsideMonorepo } = await loadModule();
      const visited: string[] = [];

      const result = isInsideMonorepo(
        'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@cleocode\\cleo\\scripts',
        {
          dirname: win32.dirname,
          join: win32.join,
          existsSync: (candidate) => {
            visited.push(candidate);
            if (visited.length > 32) {
              throw new Error('isInsideMonorepo did not terminate at Windows drive root');
            }
            return false;
          },
        },
      );

      expect(result).toBe(false);
      expect(visited[visited.length - 1]).toBe('C:\\pnpm-workspace.yaml');
    });

    it('terminates at Windows UNC root when no workspace marker exists', async () => {
      const { isInsideMonorepo } = await loadModule();
      const visited: string[] = [];

      const result = isInsideMonorepo(
        '\\\\fileserver\\share\\npm\\node_modules\\@cleocode\\cleo\\scripts',
        {
          dirname: win32.dirname,
          join: win32.join,
          existsSync: (candidate) => {
            visited.push(candidate);
            if (visited.length > 32) {
              throw new Error('isInsideMonorepo did not terminate at Windows UNC root');
            }
            return false;
          },
        },
      );

      expect(result).toBe(false);
      expect(visited[visited.length - 1]).toBe('\\\\fileserver\\share\\pnpm-workspace.yaml');
    });

    it('detects pnpm-workspace.yaml in a Windows ancestor directory', async () => {
      const { isInsideMonorepo } = await loadModule();

      const result = isInsideMonorepo('D:\\work\\cleo\\packages\\cleo\\scripts', {
        dirname: win32.dirname,
        join: win32.join,
        existsSync: (candidate) => candidate === 'D:\\work\\cleo\\pnpm-workspace.yaml',
      });

      expect(result).toBe(true);
    });

    it('terminates at POSIX root when no workspace marker exists', async () => {
      const { isInsideMonorepo } = await loadModule();
      const visited: string[] = [];

      const result = isInsideMonorepo('/usr/local/lib/node_modules/@cleocode/cleo/scripts', {
        dirname: posix.dirname,
        join: posix.join,
        existsSync: (candidate) => {
          visited.push(candidate);
          return false;
        },
      });

      expect(result).toBe(false);
      expect(visited[visited.length - 1]).toBe('/pnpm-workspace.yaml');
    });

    it('detects pnpm-workspace.yaml in a POSIX ancestor directory', async () => {
      const { isInsideMonorepo } = await loadModule();

      const result = isInsideMonorepo('/home/dev/cleo/packages/cleo/scripts', {
        dirname: posix.dirname,
        join: posix.join,
        existsSync: (candidate) => candidate === '/home/dev/cleo/pnpm-workspace.yaml',
      });

      expect(result).toBe(true);
    });
  });

  describe('CLI execution', () => {
    it('exits 0 silently when invoked inside the monorepo', () => {
      const res = spawnSync(process.execPath, [SCRIPT_PATH], {
        encoding: 'utf8',
        timeout: 10_000,
      });

      expect(res.status).toBe(0);
      expect(res.stderr).toBe('');
    });

    it('resolves the public core entry without loading it or requiring exported metadata', () => {
      const isolatedDir = mkdtempSync(resolve(tmpdir(), 'cleo-postinstall-'));
      tempDirs.push(isolatedDir);
      const copiedScript = resolve(isolatedDir, 'postinstall-check-core.mjs');
      copyFileSync(SCRIPT_PATH, copiedScript);
      const core = resolve(isolatedDir, 'node_modules/@cleocode/core');
      mkdirSync(core, { recursive: true });
      writeFileSync(
        resolve(core, 'package.json'),
        JSON.stringify({ exports: { '.': './index.js' } }),
      );
      writeFileSync(resolve(core, 'index.js'), 'throw Error("do not load the runtime")');

      const result = spawnSync(process.execPath, [copiedScript], {
        cwd: isolatedDir,
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
    });

    it('exits 0 and prints the missing-core message when run outside a monorepo without @cleocode/core', () => {
      const isolatedDir = mkdtempSync(resolve(tmpdir(), 'cleo-postinstall-'));
      tempDirs.push(isolatedDir);
      const copiedScript = resolve(isolatedDir, 'postinstall-check-core.mjs');
      copyFileSync(SCRIPT_PATH, copiedScript);

      const res = spawnSync(process.execPath, [copiedScript], {
        cwd: isolatedDir,
        encoding: 'utf8',
        timeout: 10_000,
      });

      expect(res.status).toBe(0);
      expect(res.stderr).toContain('Missing Dependency');
      expect(res.stderr).toContain('@cleocode/cleo requires @cleocode/core');
    });
  });
});
