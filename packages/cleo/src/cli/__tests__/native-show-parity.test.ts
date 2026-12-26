/**
 * ADR-101 Stage 1 slice 1 (T15412): byte-for-byte parity and fallback safety
 * tests for native read-only `cleo show` (`crates/cleo-store` + `cleo-warm`).
 *
 * Proves:
 * - AC1: native `cleo show <id>`, `--full`, and `--field <ptr>` return output
 *   byte-identical to the real Node CLI path (after normalizing `requestId`,
 *   `timestamp`, and `duration_ms`) on a fixture store AND on a temp copy of a
 *   real store (when available), covering MVI `_withheld`, hoisted `acRows`,
 *   withheld-field `--field` promotion (T12108), archived tasks, not-found,
 *   pointer-miss fallback, unicode, large descriptions, and relations +
 *   verification + evidence.
 * - AC3: strictly read-only open (no writes, no WAL checkpoint, works on a
 *   0444 read-only DB file, respects `<dbPath>.restoring` before/after open
 *   without creating `-shm`), narrow provable project resolution (falls back on
 *   env overrides, linked/bare worktrees, tombstones, invalid roots), exact
 *   known migration set (rejects missing, future, NULL-name, and non-timestamp
 *   migrations), structured/malformed acceptance gate fallback, session-binding
 *   fallback, missing/unloadable binary, `CLEO_NATIVE=0`, and native errors.
 *
 * @task T15412
 * @epic T15357
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { installLauncher } from '../../../bin/install-launcher.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLEO_PKG_ROOT = resolve(__dirname, '../../..');
const REPO_ROOT = resolve(CLEO_PKG_ROOT, '../..');
const BIN_DIR = join(CLEO_PKG_ROOT, 'bin');

/** Normalize only the per-invocation volatile fields allowed by T15412 AC1. */
function normalizeEnvelope(stdout: string): string {
  return stdout
    .replace(/"requestId":"[^"]+"/g, '"requestId":"<requestId>"')
    .replace(/"timestamp":"[^"]+"/g, '"timestamp":"<timestamp>"')
    .replace(/"duration_ms":\d+/g, '"duration_ms":0');
}

/** Locate the compiled native binary (`cleo-warm`) if present on this host. */
function resolveNativeBinary(): string | null {
  const exe = process.platform === 'win32' ? 'cleo-warm.exe' : 'cleo-warm';
  const candidates = [
    process.env.CLEO_TEST_NATIVE_BIN,
    process.env.CLEO_NATIVE_BIN,
    join(REPO_ROOT, 'target/release', exe),
    join(REPO_ROOT, 'target/debug', exe),
    join(BIN_DIR, 'native', `warm-${process.platform}-${process.arch}`, exe),
  ].filter((p): p is string => Boolean(p));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

/** Locate a runnable Node CLI invocation and its `bin/` directory for real fallback tests. */
function resolveNodeCli(): { cmd: string; prefixArgs: string[]; directBinDir: string } | null {
  const distEntry = join(CLEO_PKG_ROOT, 'dist/cli/index.js');
  if (existsSync(distEntry)) {
    return {
      cmd: process.execPath,
      prefixArgs: ['--disable-warning=ExperimentalWarning', join(BIN_DIR, 'cleo.js')],
      directBinDir: BIN_DIR,
    };
  }
  const npmRoot = spawnSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 5_000 });
  if (npmRoot.status === 0) {
    const globalBinDir = join(npmRoot.stdout.trim(), '@cleocode/cleo/bin');
    const globalCleoJs = join(globalBinDir, 'cleo.js');
    if (existsSync(globalCleoJs)) {
      return {
        cmd: process.execPath,
        prefixArgs: ['--disable-warning=ExperimentalWarning', globalCleoJs],
        directBinDir: globalBinDir,
      };
    }
  }
  const whichCmd = process.platform === 'win32' ? 'where' : 'which';
  const which = spawnSync(whichCmd, ['cleo'], { encoding: 'utf8', timeout: 5_000 });
  const installedBin = which.status === 0 ? which.stdout.trim().split(/\r?\n/)[0] : '';
  if (installedBin && existsSync(installedBin)) {
    const resolvedBin = realpathSync(installedBin);
    const installedDir = dirname(resolvedBin);
    const cleoJs = join(installedDir, 'cleo.js');
    if (existsSync(cleoJs)) {
      return {
        cmd: process.execPath,
        prefixArgs: ['--disable-warning=ExperimentalWarning', cleoJs],
        directBinDir: installedDir,
      };
    }
  }
  return null;
}

/** Locate a real store `cleo.db` to copy into a temp directory (never opened in place). */
function resolveRealStoreDb(): string | null {
  const gitFile = join(REPO_ROOT, '.git');
  if (existsSync(gitFile) && statSync(gitFile).isFile()) {
    const marker = readFileSync(gitFile, 'utf8').trim();
    const match = /^gitdir:\s*(.+)$/.exec(marker);
    if (match?.[1]) {
      const link = resolve(REPO_ROOT, match[1].trim());
      const mainRepo = resolve(link, '../../..');
      const db = join(mainRepo, '.cleo/cleo.db');
      if (existsSync(db)) return db;
    }
  }
  const direct = join(REPO_ROOT, '.cleo/cleo.db');
  return existsSync(direct) ? direct : null;
}

const nativeBin = resolveNativeBinary();
const nodeCli = resolveNodeCli();
const posix = process.platform !== 'win32';
const requireNativeParity = process.env.CLEO_TEST_REQUIRE_NATIVE_PARITY === '1';

describe('native parity CI guard (T15412)', () => {
  it('never skips native parity tests when CLEO_TEST_REQUIRE_NATIVE_PARITY=1', () => {
    if (!requireNativeParity) return;
    expect(posix, 'CI native parity requires a POSIX runner').toBe(true);
    expect(nativeBin, 'CLEO_TEST_NATIVE_BIN or built cleo-warm binary must exist').not.toBeNull();
    expect(nodeCli, 'Built packages/cleo/dist/cli/index.js must exist').not.toBeNull();
  });
});

describe.runIf(posix && nativeBin !== null && nodeCli !== null)(
  'native read-only cleo show parity and safety (T15412)',
  () => {
    let rootDir = '';
    let fixtureProject = '';
    let fixtureHome = '';
    let fakeNodeDir = '';
    let realNodeDir = '';
    let activeTaskId = '';
    let archivedTaskId = '';
    let unicodeTaskId = '';
    let largeDescTaskId = '';
    let richTaskId = '';
    let evidencedTaskId = '';
    let malformedGateTaskId = '';
    let sessionId = '';

    /**
     * Minimal isolated environment with NO project-override vars (`CLEO_ROOT`,
     * `CLEO_DIR`, `CLEO_PROJECT_ROOT`, `CLEO_WORKTREE_ROOT`) and NO leaked
     * terminal/provider/CI session-binding vars (`GITHUB_RUN_ID`, `TMUX_PANE`,
     * `TERM_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`, `CLEO_AGENT_ID`, etc.).
     */
    function baseEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
      return {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        LANG: 'C.UTF-8',
        TZ: 'UTC',
        HOME: home,
        XDG_DATA_HOME: join(home, 'xdg-data'),
        XDG_CONFIG_HOME: join(home, 'xdg-config'),
        XDG_CACHE_HOME: join(home, 'xdg-cache'),
        XDG_STATE_HOME: join(home, 'xdg-state'),
        CLEO_HOME: join(home, 'cleo-home'),
        CLEO_WARM: '0',
        CLEO_WARM_AUTOSTART: '0',
        CLEO_NO_UPDATE_NOTICE: '1',
        CLEO_EXECUTION_SESSION_ID: 't15412-parity-exec',
        ...extra,
      };
    }

    function runNode(
      project: string,
      home: string,
      args: string[],
      extraEnv: Record<string, string> = {},
    ) {
      const cli = nodeCli as NonNullable<typeof nodeCli>;
      return spawnSync(cli.cmd, [...cli.prefixArgs, ...args], {
        cwd: project,
        env: baseEnv(home, { CLEO_NATIVE: '0', ...extraEnv }),
        encoding: 'utf8',
        timeout: 30_000,
      });
    }

    function runNativeStrict(
      project: string,
      home: string,
      args: string[],
      extraEnv: Record<string, string> = {},
    ) {
      return spawnSync(nativeBin as string, args, {
        cwd: project,
        env: baseEnv(home, {
          CLEO_NATIVE: '1',
          CLEO_WARM_DIRECT: BIN_DIR,
          // Fake `node` exits 91 so any unintended fallback fails immediately.
          PATH: `${fakeNodeDir}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
          ...extraEnv,
        }),
        encoding: 'utf8',
        timeout: 15_000,
      });
    }

    function runNativeWithFallbackSpy(
      project: string,
      home: string,
      args: string[],
      extraEnv: Record<string, string> = {},
    ) {
      return spawnSync(nativeBin as string, args, {
        cwd: project,
        env: baseEnv(home, {
          CLEO_WARM_DIRECT: BIN_DIR,
          PATH: `${fakeNodeDir}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
          ...extraEnv,
        }),
        encoding: 'utf8',
        timeout: 15_000,
      });
    }

    /** Run `cleo-warm` with the real `node` on PATH so fallback paths execute end-to-end. */
    function runNativeWithRealFallback(
      project: string,
      home: string,
      args: string[],
      extraEnv: Record<string, string> = {},
    ) {
      const cli = nodeCli as NonNullable<typeof nodeCli>;
      return spawnSync(nativeBin as string, args, {
        cwd: project,
        env: baseEnv(home, {
          CLEO_NATIVE: '1',
          CLEO_WARM_DIRECT: cli.directBinDir,
          PATH: `${realNodeDir}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
          ...extraEnv,
        }),
        encoding: 'utf8',
        timeout: 30_000,
      });
    }

    /** Copy a seeded fixture store into a valid standalone project root (.git + project-info.json). */
    function copySeededProject(name: string): string {
      const dir = join(rootDir, name);
      mkdirSync(join(dir, '.cleo'), { recursive: true });
      mkdirSync(join(dir, '.git'), { recursive: true });
      copyFileSync(join(fixtureProject, '.cleo/cleo.db'), join(dir, '.cleo/cleo.db'));
      if (existsSync(join(fixtureProject, '.cleo/project-info.json'))) {
        copyFileSync(
          join(fixtureProject, '.cleo/project-info.json'),
          join(dir, '.cleo/project-info.json'),
        );
      }
      return dir;
    }

    beforeAll(() => {
      rootDir = mkdtempSync(join(tmpdir(), 'cleo-t15412-'));
      fixtureProject = join(rootDir, 'project');
      fixtureHome = join(rootDir, 'home');
      fakeNodeDir = join(rootDir, 'fake-node');
      realNodeDir = join(rootDir, 'real-node');
      mkdirSync(fixtureProject, { recursive: true });
      mkdirSync(join(fixtureProject, '.git'), { recursive: true });
      mkdirSync(fixtureHome, { recursive: true });
      mkdirSync(fakeNodeDir, { recursive: true });
      mkdirSync(realNodeDir, { recursive: true });

      // Fake `node` spy prints `FALLBACK:<args>` and exits 91.
      writeFileSync(join(fakeNodeDir, 'node'), '#!/bin/sh\necho "FALLBACK:$*"\nexit 91\n', {
        mode: 0o755,
      });
      // Wrapper pinning the exact test-runner Node executable for real fallback parity checks.
      writeFileSync(join(realNodeDir, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, {
        mode: 0o755,
      });

      // Seed a real fixture store via the real Node CLI (zero hand-crafted DB).
      const initRes = runNode(fixtureProject, fixtureHome, ['init', '--name', 't15412-fixture']);
      expect(initRes.status, initRes.stderr + initRes.stdout).toBe(0);

      const sessRes = runNode(fixtureProject, fixtureHome, [
        'session',
        'start',
        '--scope',
        'global',
        '--name',
        't15412-parity',
      ]);
      expect(sessRes.status, sessRes.stderr + sessRes.stdout).toBe(0);
      sessionId = (JSON.parse(sessRes.stdout) as { data: { id: string } }).data.id;

      const sEnv = { CLEO_SESSION_ID: sessionId };
      const sagaRes = runNode(
        fixtureProject,
        fixtureHome,
        [
          'saga',
          'create',
          '--title',
          'Parity Saga',
          '--description',
          'Root saga for T15412 parity fixture',
          '--acceptance',
          'AC1|AC2|AC3|AC4|AC5',
          '--output',
          'id',
        ],
        sEnv,
      );
      expect(sagaRes.status, sagaRes.stderr + sagaRes.stdout).toBe(0);
      const sagaId = sagaRes.stdout.trim();

      const epicRes = runNode(
        fixtureProject,
        fixtureHome,
        [
          'add',
          '--type',
          'epic',
          '--parent',
          sagaId,
          '--title',
          'Parity Epic',
          '--description',
          'Parent epic for T15412 parity fixture',
          '--acceptance',
          'Epic criterion one',
          '--field',
          '/data/created/0',
        ],
        sEnv,
      );
      expect(epicRes.status, epicRes.stderr + epicRes.stdout).toBe(0);
      const epicId = epicRes.stdout.trim();

      const taskRes = runNode(
        fixtureProject,
        fixtureHome,
        [
          'add',
          '--type',
          'task',
          '--parent',
          epicId,
          '--priority',
          'high',
          '--title',
          'Active parity task',
          '--description',
          'Detailed description verified for _withheld byte parity and --field T12108 fallback.',
          '--acceptance',
          'First acceptance criterion|Second acceptance criterion',
          '--field',
          '/data/created/0',
        ],
        sEnv,
      );
      expect(taskRes.status, taskRes.stderr + taskRes.stdout).toBe(0);
      activeTaskId = taskRes.stdout.trim();

      const startRes = runNode(fixtureProject, fixtureHome, ['start', activeTaskId], sEnv);
      expect(startRes.status, startRes.stderr + startRes.stdout).toBe(0);

      const archAddRes = runNode(
        fixtureProject,
        fixtureHome,
        [
          'add',
          '--type',
          'task',
          '--parent',
          epicId,
          '--title',
          'Archived parity task',
          '--description',
          'Task archived for native parity test',
          '--acceptance',
          'Archived criterion',
          '--field',
          '/data/created/0',
        ],
        sEnv,
      );
      expect(archAddRes.status, archAddRes.stderr + archAddRes.stdout).toBe(0);
      archivedTaskId = archAddRes.stdout.trim();

      // Unicode task: CJK, 4-byte emoji surrogate pairs, accents, quotes, backslashes.
      const unicodeRes = runNode(
        fixtureProject,
        fixtureHome,
        [
          'add',
          '--type',
          'task',
          '--parent',
          epicId,
          '--title',
          '日本語タスク 🚀 café',
          '--description',
          'Unicode body: 漢字 · Ω · 🧪🚀✨ · "quoted" & \\backslash\\path\nSecond line — naïve résumé',
          '--acceptance',
          '基準一 🚀|Critère café',
          '--field',
          '/data/created/0',
        ],
        sEnv,
      );
      expect(unicodeRes.status, unicodeRes.stderr + unicodeRes.stdout).toBe(0);
      unicodeTaskId = unicodeRes.stdout.trim();

      // Large description task (~20 KiB with newlines, tabs, quotes, backslashes, unicode).
      const largeDesc = Array.from(
        { length: 240 },
        (_, i) =>
          `Line ${i.toString().padStart(3, '0')}: "parity" \\t\t\\n check — 日本語 🚀 payload chunk ${'abcdefghij'.repeat(4)}`,
      ).join('\n');
      const largeRes = runNode(
        fixtureProject,
        fixtureHome,
        [
          'add',
          '--type',
          'task',
          '--parent',
          epicId,
          '--title',
          'Large description parity task',
          '--description',
          largeDesc,
          '--acceptance',
          'Large description matches byte-for-byte',
          '--field',
          '/data/created/0',
        ],
        sEnv,
      );
      expect(largeRes.status, largeRes.stderr + largeRes.stdout).toBe(0);
      largeDescTaskId = largeRes.stdout.trim();

      // Dependency + relations + verification task.
      const depRes = runNode(
        fixtureProject,
        fixtureHome,
        [
          'add',
          '--type',
          'task',
          '--parent',
          epicId,
          '--title',
          'Dependency target task',
          '--description',
          'Dependency target for relations/verification parity',
          '--acceptance',
          'Dep criterion',
          '--field',
          '/data/created/0',
        ],
        sEnv,
      );
      expect(depRes.status, depRes.stderr + depRes.stdout).toBe(0);
      const depTaskId = depRes.stdout.trim();

      const richRes = runNode(
        fixtureProject,
        fixtureHome,
        [
          'add',
          '--type',
          'task',
          '--parent',
          epicId,
          '--depends',
          depTaskId,
          '--title',
          'Relations and verification parity task',
          '--description',
          'Task with depends, relates, and verification payload',
          '--acceptance',
          'Relations AC|Verification AC',
          '--field',
          '/data/created/0',
        ],
        sEnv,
      );
      expect(richRes.status, richRes.stderr + richRes.stdout).toBe(0);
      richTaskId = richRes.stdout.trim();

      const rel1 = runNode(
        fixtureProject,
        fixtureHome,
        ['relates', 'add', richTaskId, activeTaskId, 'blocks', 'Blocks parity check'],
        sEnv,
      );
      expect(rel1.status, rel1.stderr + rel1.stdout).toBe(0);
      const rel2 = runNode(
        fixtureProject,
        fixtureHome,
        ['relates', 'add', richTaskId, depTaskId, 'related', 'Related parity check'],
        sEnv,
      );
      expect(rel2.status, rel2.stderr + rel2.stdout).toBe(0);

      // Task with passed gate + evidence (triggers Node's offline gateStaleness fallback).
      const evidencedRes = runNode(
        fixtureProject,
        fixtureHome,
        [
          'add',
          '--type',
          'task',
          '--parent',
          epicId,
          '--title',
          'Evidenced verification task',
          '--description',
          'Has recorded passed gate evidence so native falls back to Node',
          '--acceptance',
          'Evidenced AC',
          '--field',
          '/data/created/0',
        ],
        sEnv,
      );
      expect(evidencedRes.status, evidencedRes.stderr + evidencedRes.stdout).toBe(0);
      evidencedTaskId = evidencedRes.stdout.trim();

      // Task whose acceptance_json will be mutated to a malformed structured gate.
      const malformedRes = runNode(
        fixtureProject,
        fixtureHome,
        [
          'add',
          '--type',
          'task',
          '--parent',
          epicId,
          '--title',
          'Malformed acceptance gate task',
          '--description',
          'Tests fallback on malformed stored acceptance gate',
          '--acceptance',
          'Placeholder AC',
          '--field',
          '/data/created/0',
        ],
        sEnv,
      );
      expect(malformedRes.status, malformedRes.stderr + malformedRes.stdout).toBe(0);
      malformedGateTaskId = malformedRes.stdout.trim();

      // Seed DB-only state transitions (archived status, non-passed verification JSON,
      // passed-with-evidence verification JSON, and malformed acceptance gate),
      // then checkpoint WAL so copies inherit all rows cleanly.
      const db = new DatabaseSync(join(fixtureProject, '.cleo/cleo.db'));
      db.prepare(
        "UPDATE tasks_tasks SET status = 'archived', archived_at = '2026-12-20T00:00:00.000Z' WHERE id = ?",
      ).run(archivedTaskId);
      db.prepare('UPDATE tasks_tasks SET verification_json = ? WHERE id = ?').run(
        JSON.stringify({
          passed: false,
          round: 1,
          gates: { implemented: false, testsPassed: false },
          lastAgent: 'worker',
          lastUpdated: '2026-12-21T00:00:00.000Z',
          failureLog: [{ round: 1, gate: 'testsPassed', reason: 'initial test failure' }],
        }),
        richTaskId,
      );
      db.prepare('UPDATE tasks_tasks SET verification_json = ? WHERE id = ?').run(
        JSON.stringify({
          passed: false,
          round: 1,
          gates: { implemented: true },
          lastAgent: 'worker',
          lastUpdated: '2026-12-21T00:00:00.000Z',
          evidence: {
            implemented: {
              atoms: [{ kind: 'note', text: 'recorded evidence' }],
              recordedAt: '2026-12-21T00:00:00.000Z',
            },
          },
        }),
        evidencedTaskId,
      );
      db.prepare('UPDATE tasks_tasks SET acceptance_json = ? WHERE id = ?').run(
        JSON.stringify([{ kind: 'test', description: 'missing required command and expect' }]),
        malformedGateTaskId,
      );
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      db.close();
    }, 90_000);

    afterAll(() => {
      if (rootDir) {
        try {
          const roDb = join(rootDir, 'ro-project/.cleo/cleo.db');
          if (existsSync(roDb)) chmodSync(roDb, 0o644);
        } catch {
          // Best-effort cleanup.
        }
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    it('AC1: matches Node byte-for-byte on fixture store (MVI, --full, --field, withheld, archived, not-found, unicode, large-description, relations/verification)', () => {
      const sEnv = { CLEO_SESSION_ID: sessionId };
      const cases: Array<{ label: string; args: string[]; expectedExit: number }> = [
        { label: 'MVI default', args: ['show', activeTaskId], expectedExit: 0 },
        { label: 'full record', args: ['show', activeTaskId, '--full'], expectedExit: 0 },
        {
          label: '--field scalar',
          args: ['show', activeTaskId, '--field', '/data/task/title'],
          expectedExit: 0,
        },
        {
          label: '--field withheld promotion (T12108)',
          args: ['show', activeTaskId, '--field', '/data/task/description'],
          expectedExit: 0,
        },
        {
          label: '--field pretty object',
          args: ['show', activeTaskId, '--field', '/data/task/relationCounts'],
          expectedExit: 0,
        },
        {
          label: '--field boolean',
          args: ['show', activeTaskId, '--field', '/data/view/gatesStatus/implemented'],
          expectedExit: 0,
        },
        { label: 'archived MVI', args: ['show', archivedTaskId], expectedExit: 0 },
        { label: 'archived --full', args: ['show', archivedTaskId, '--full'], expectedExit: 0 },
        { label: 'not-found', args: ['show', 'T999999'], expectedExit: 4 },
        { label: 'unicode MVI', args: ['show', unicodeTaskId], expectedExit: 0 },
        { label: 'unicode --full', args: ['show', unicodeTaskId, '--full'], expectedExit: 0 },
        {
          label: 'unicode --field title',
          args: ['show', unicodeTaskId, '--field', '/data/task/title'],
          expectedExit: 0,
        },
        {
          label: 'unicode --field description',
          args: ['show', unicodeTaskId, '--field', '/data/task/description'],
          expectedExit: 0,
        },
        { label: 'large description MVI', args: ['show', largeDescTaskId], expectedExit: 0 },
        {
          label: 'large description --full',
          args: ['show', largeDescTaskId, '--full'],
          expectedExit: 0,
        },
        {
          label: 'large description --field',
          args: ['show', largeDescTaskId, '--field', '/data/task/description'],
          expectedExit: 0,
        },
        {
          label: 'relations + verification MVI',
          args: ['show', richTaskId],
          expectedExit: 0,
        },
        {
          label: 'relations + verification --full',
          args: ['show', richTaskId, '--full'],
          expectedExit: 0,
        },
        {
          label: 'relations --field',
          args: ['show', richTaskId, '--field', '/data/task/relates'],
          expectedExit: 0,
        },
        {
          label: 'verification --field',
          args: ['show', richTaskId, '--field', '/data/task/verification'],
          expectedExit: 0,
        },
      ];

      for (const tc of cases) {
        const nodeRes = runNode(fixtureProject, fixtureHome, tc.args, sEnv);
        const nativeRes = runNativeStrict(fixtureProject, fixtureHome, tc.args, sEnv);

        expect(nodeRes.status, `${tc.label} node exit`).toBe(tc.expectedExit);
        expect(nativeRes.status, `${tc.label} native exit (stderr=${nativeRes.stderr})`).toBe(
          tc.expectedExit,
        );
        expect(normalizeEnvelope(nativeRes.stdout), `${tc.label} byte parity`).toBe(
          normalizeEnvelope(nodeRes.stdout),
        );
      }
    });

    it('AC1: matches Node byte-for-byte via clean fallback on pointer-miss, passed-evidence staleness, and malformed acceptance gate', () => {
      const sEnv = { CLEO_SESSION_ID: sessionId };
      const fallbackParityCases: Array<{ label: string; args: string[] }> = [
        {
          label: 'pointer-miss',
          args: ['show', activeTaskId, '--field', '/data/task/doesNotExist'],
        },
        {
          label: 'passed gate with evidence (offline gateStaleness)',
          args: ['show', evidencedTaskId, '--full'],
        },
        {
          label: 'malformed structured acceptance gate (converters.ts:183)',
          args: ['show', malformedGateTaskId],
        },
      ];

      for (const tc of fallbackParityCases) {
        // Prove the native binary delegates to Node rather than guessing.
        const spyRes = runNativeWithFallbackSpy(fixtureProject, fixtureHome, tc.args, {
          CLEO_NATIVE: '1',
          ...sEnv,
        });
        expect(spyRes.status, `${tc.label} must fall back to Node`).toBe(91);

        // Prove end-to-end output with real Node fallback is byte-identical.
        const nodeRes = runNode(fixtureProject, fixtureHome, tc.args, sEnv);
        const endToEndRes = runNativeWithRealFallback(fixtureProject, fixtureHome, tc.args, sEnv);
        expect(endToEndRes.status, `${tc.label} exit parity`).toBe(nodeRes.status);
        expect(normalizeEnvelope(endToEndRes.stdout), `${tc.label} stdout parity`).toBe(
          normalizeEnvelope(nodeRes.stdout),
        );
      }
    }, 60_000);

    it('AC1: matches Node byte-for-byte on a temp copy of the real store when present', () => {
      const realDb = resolveRealStoreDb();
      if (!realDb) return;

      const copyProject = join(rootDir, 'real-copy');
      mkdirSync(join(copyProject, '.cleo'), { recursive: true });
      mkdirSync(join(copyProject, '.git'), { recursive: true });
      copyFileSync(realDb, join(copyProject, '.cleo/cleo.db'));
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(`${realDb}${suffix}`)) {
          copyFileSync(`${realDb}${suffix}`, join(copyProject, `.cleo/cleo.db${suffix}`));
        }
      }
      const realInfo = join(dirname(realDb), 'project-info.json');
      if (existsSync(realInfo)) {
        copyFileSync(realInfo, join(copyProject, '.cleo/project-info.json'));
      }

      // Pick one active/pending task (without structured acceptance gates or recorded pass)
      // and one archived task from the copied DB.
      const db = new DatabaseSync(join(copyProject, '.cleo/cleo.db'), { readOnly: true });
      const sampleOpen = db
        .prepare(
          "SELECT id FROM tasks_tasks WHERE status IN ('pending', 'active') AND (verification_json IS NULL OR verification_json NOT LIKE '%\"implemented\":true%') AND (acceptance_json IS NULL OR acceptance_json NOT LIKE '%{\"kind\":%') LIMIT 1",
        )
        .get() as { id: string } | undefined;
      const sampleArchived = db
        .prepare(
          "SELECT id FROM tasks_tasks WHERE status = 'archived' AND (acceptance_json IS NULL OR acceptance_json NOT LIKE '%{\"kind\":%') LIMIT 1",
        )
        .get() as { id: string } | undefined;
      db.close();
      // Clear terminal bindings in the isolated temp copy so unbound session parity is deterministic.
      const rw = new DatabaseSync(join(copyProject, '.cleo/cleo.db'));
      rw.exec('DELETE FROM session_terminal_bindings');
      rw.close();

      const targets: string[][] = [['show', 'T999999']];
      if (sampleOpen) {
        targets.push(
          ['show', sampleOpen.id],
          ['show', sampleOpen.id, '--full'],
          ['show', sampleOpen.id, '--field', '/data/task/title'],
          ['show', sampleOpen.id, '--field', '/data/task/description'],
        );
      }
      if (sampleArchived) {
        targets.push(['show', sampleArchived.id], ['show', sampleArchived.id, '--full']);
      }

      for (const args of targets) {
        const nodeRes = runNode(copyProject, fixtureHome, args);
        const nativeRes = runNativeStrict(copyProject, fixtureHome, args);
        expect(nativeRes.status, `real-copy ${args.join(' ')} exit`).toBe(nodeRes.status);
        expect(normalizeEnvelope(nativeRes.stdout), `real-copy ${args.join(' ')} parity`).toBe(
          normalizeEnvelope(nodeRes.stdout),
        );
      }
    }, 60_000);

    it('AC3: opens strictly read-only without mutating DB mtime/size or creating WAL/SHM', () => {
      const roProject = copySeededProject('ro-project');
      const roDbPath = join(roProject, '.cleo/cleo.db');
      const roInit = new DatabaseSync(roDbPath);
      roInit.exec('PRAGMA journal_mode = DELETE');
      roInit.close();

      chmodSync(roDbPath, 0o444);
      const before = statSync(roDbPath);

      const res = runNativeStrict(roProject, fixtureHome, ['show', activeTaskId], {
        CLEO_SESSION_ID: sessionId,
      });
      expect(res.status, res.stderr).toBe(0);
      expect(JSON.parse(res.stdout).data.task.id).toBe(activeTaskId);

      const after = statSync(roDbPath);
      expect(after.mtimeMs).toBe(before.mtimeMs);
      expect(after.size).toBe(before.size);
      expect(existsSync(`${roDbPath}-wal`)).toBe(false);
      expect(existsSync(`${roDbPath}-shm`)).toBe(false);
    });

    it('AC3: falls back to Node on every required fallback reason', () => {
      const sEnv = { CLEO_SESSION_ID: sessionId };

      // 1. CLEO_NATIVE=0
      const disabled = runNativeWithFallbackSpy(
        fixtureProject,
        fixtureHome,
        ['show', activeTaskId],
        { CLEO_NATIVE: '0', ...sEnv },
      );
      expect(disabled.status).toBe(91);
      expect(disabled.stdout).toContain('FALLBACK:');

      // 2. Unsupported verb
      const verb = runNativeWithFallbackSpy(fixtureProject, fixtureHome, ['list'], {
        CLEO_NATIVE: '1',
        ...sEnv,
      });
      expect(verb.status).toBe(91);

      // 3. Unsupported flags & batch show
      for (const args of [
        ['show', activeTaskId, '--human'],
        ['show', activeTaskId, '--history'],
        ['show', activeTaskId, '--relations'],
        ['show', activeTaskId, '--output', 'id'],
        ['show', activeTaskId, archivedTaskId],
      ]) {
        const res = runNativeWithFallbackSpy(fixtureProject, fixtureHome, args, {
          CLEO_NATIVE: '1',
          ...sEnv,
        });
        expect(res.status, `expected fallback for ${args.join(' ')}`).toBe(91);
      }

      // 4. Restore marker (<dbPath>.restoring) — must fall back and create NO -shm.
      const restoringProject = copySeededProject('restoring-project');
      const restoringDb = join(restoringProject, '.cleo/cleo.db');
      const walSetup = new DatabaseSync(restoringDb);
      walSetup.exec('PRAGMA journal_mode = WAL');
      walSetup.close();
      rmSync(`${restoringDb}-shm`, { force: true });
      rmSync(`${restoringDb}-wal`, { force: true });
      writeFileSync(`${restoringDb}.restoring`, '{"pid":1,"startedAt":"2026-12-21T00:00:00.000Z"}');
      const restoringRes = runNativeWithFallbackSpy(
        restoringProject,
        fixtureHome,
        ['show', activeTaskId],
        { CLEO_NATIVE: '1', ...sEnv },
      );
      expect(restoringRes.status).toBe(91);
      expect(existsSync(`${restoringDb}-shm`)).toBe(false);
      expect(existsSync(`${restoringDb}-wal`)).toBe(false);

      // 5. Disallowed project env overrides MUST fall back (AC1 / AC4).
      for (const [varName, value] of [
        ['CLEO_DIR', join(fixtureProject, '.cleo')],
        ['CLEO_ROOT', fixtureProject],
        ['CLEO_PROJECT_ROOT', fixtureProject],
      ] as const) {
        const res = runNativeWithFallbackSpy(fixtureProject, fixtureHome, ['show', activeTaskId], {
          CLEO_NATIVE: '1',
          ...sEnv,
          [varName]: value,
        });
        expect(res.status, `expected fallback when ${varName} is set`).toBe(91);
      }

      // 6. Bare-repo worktree, `.bare` hub, submodule gitlink, and bare CLEO_WORKTREE_ROOT MUST fall back.
      const bareRepo = join(rootDir, 'bare-app.git');
      mkdirSync(join(bareRepo, 'worktrees/wt1'), { recursive: true });
      mkdirSync(join(bareRepo, 'objects'), { recursive: true });
      writeFileSync(join(bareRepo, 'HEAD'), 'ref: refs/heads/main\n');
      writeFileSync(join(bareRepo, 'config'), '[core]\n\tbare = true\n');
      const bareWt = join(rootDir, 'bare-worktree');
      mkdirSync(bareWt, { recursive: true });
      writeFileSync(join(bareWt, '.git'), `gitdir: ${join(bareRepo, 'worktrees/wt1')}\n`);
      const bareRes = runNativeWithFallbackSpy(bareWt, fixtureHome, ['show', activeTaskId], {
        CLEO_NATIVE: '1',
        ...sEnv,
      });
      expect(bareRes.status).toBe(91);
      expect(
        runNativeWithFallbackSpy(fixtureProject, fixtureHome, ['show', activeTaskId], {
          CLEO_NATIVE: '1',
          ...sEnv,
          CLEO_WORKTREE_ROOT: bareWt,
        }).status,
      ).toBe(91);

      const subDir = join(rootDir, 'submodule-dir');
      mkdirSync(subDir, { recursive: true });
      writeFileSync(join(subDir, '.git'), `gitdir: ${join(fixtureProject, '.git/modules/sub')}\n`);
      expect(
        runNativeWithFallbackSpy(subDir, fixtureHome, ['show', activeTaskId], {
          CLEO_NATIVE: '1',
          ...sEnv,
        }).status,
      ).toBe(91);

      // 7. Relocation tombstone (.cleo-moved.json) & invalid project root MUST fall back.
      const tombProject = copySeededProject('tombstone-project');
      writeFileSync(
        join(tombProject, '.cleo-moved.json'),
        JSON.stringify({
          projectId: 'proj-1',
          movedTo: join(tombProject, 'moved'),
          at: '2026-12-21T00:00:00.000Z',
        }),
      );
      const tombRes = runNativeWithFallbackSpy(tombProject, fixtureHome, ['show', activeTaskId], {
        CLEO_NATIVE: '1',
        ...sEnv,
      });
      expect(tombRes.status).toBe(91);

      // Linked worktree pointing at a tombstoned main repo MUST also fall back.
      const tombWt = join(rootDir, 'tombstone-wt');
      mkdirSync(join(tombProject, '.git/worktrees/tomb-wt'), { recursive: true });
      mkdirSync(tombWt, { recursive: true });
      writeFileSync(
        join(tombWt, '.git'),
        `gitdir: ${join(tombProject, '.git/worktrees/tomb-wt')}\n`,
      );
      expect(
        runNativeWithFallbackSpy(tombWt, fixtureHome, ['show', activeTaskId], {
          CLEO_NATIVE: '1',
          ...sEnv,
        }).status,
      ).toBe(91);

      const strayProject = copySeededProject('stray-project');
      rmSync(join(strayProject, '.git'), { recursive: true, force: true });
      rmSync(join(strayProject, '.cleo/project-info.json'), { force: true });
      const strayRes = runNativeWithFallbackSpy(strayProject, fixtureHome, ['show', activeTaskId], {
        CLEO_NATIVE: '1',
        ...sEnv,
      });
      expect(strayRes.status).toBe(91);

      // 8. Unprovable session-binding inputs MUST fall back (AC4).
      for (const extra of [
        { CLEO_AGENT_ID: 'agent-1', ...sEnv },
        { CLEO_AGENT_ID: 'agent-bare-without-provider-or-worktree' },
        { CLEO_SESSION_ID: 'ses_unknown_does_not_exist' },
      ]) {
        const res = runNativeWithFallbackSpy(fixtureProject, fixtureHome, ['show', activeTaskId], {
          CLEO_NATIVE: '1',
          ...extra,
        });
        expect(res.status, `expected fallback for session env ${JSON.stringify(extra)}`).toBe(91);
      }

      // 9a. Schema version mismatch — missing required drizzle-cleo-project migration (store behind)
      const behindProject = copySeededProject('schema-behind');
      const projectMigrationsDir = join(REPO_ROOT, 'packages/core/migrations/drizzle-cleo-project');
      const latestRequiredMigration = readdirSync(projectMigrationsDir)
        .filter((name) => existsSync(join(projectMigrationsDir, name, 'migration.sql')))
        .sort()
        .at(-1);
      expect(latestRequiredMigration).toBeTruthy();
      const behindDb = new DatabaseSync(join(behindProject, '.cleo/cleo.db'));
      behindDb
        .prepare('DELETE FROM __drizzle_migrations WHERE name = ?')
        .run(latestRequiredMigration as string);
      behindDb.close();
      expect(
        runNativeWithFallbackSpy(behindProject, fixtureHome, ['show', activeTaskId], {
          CLEO_NATIVE: '1',
          ...sEnv,
        }).status,
      ).toBe(91);

      // 9b. Schema version mismatch — unknown future, NULL-name, and non-timestamp migrations
      for (const [label, sql] of [
        [
          'future',
          "INSERT INTO __drizzle_migrations (hash, created_at, name) VALUES ('deadbeef01', 9999999999999, '20991231235959_future_schema')",
        ],
        [
          'null-name',
          "INSERT INTO __drizzle_migrations (hash, created_at, name) VALUES ('deadbeef02', 1, NULL)",
        ],
        [
          'non-timestamp',
          "INSERT INTO __drizzle_migrations (hash, created_at, name) VALUES ('deadbeef03', 1, 'custom_non_timestamp_migration')",
        ],
      ] as const) {
        const migProject = copySeededProject(`schema-${label}`);
        const migDb = new DatabaseSync(join(migProject, '.cleo/cleo.db'));
        migDb.exec(sql);
        migDb.close();
        const res = runNativeWithFallbackSpy(migProject, fixtureHome, ['show', activeTaskId], {
          CLEO_NATIVE: '1',
          ...sEnv,
        });
        expect(res.status, `expected schema fallback for ${label}`).toBe(91);
      }

      // 10. Native error — corrupt DB file
      const corruptProject = copySeededProject('corrupt-project');
      writeFileSync(join(corruptProject, '.cleo/cleo.db'), 'not-a-valid-sqlite-database');
      const corruptRes = runNativeWithFallbackSpy(
        corruptProject,
        fixtureHome,
        ['show', activeTaskId],
        { CLEO_NATIVE: '1', ...sEnv },
      );
      expect(corruptRes.status).toBe(91);

      // 11. Missing or unloadable binary rejected by install-launcher probe-before-enable
      const pkgRoot = join(rootDir, 'node_modules', '@cleocode', 'cleo');
      mkdirSync(join(pkgRoot, 'bin', 'native', `warm-linux-${process.arch}`), { recursive: true });
      for (const f of ['cleo.js', 'heap-cap.js', 'launcher.sh', 'install-launcher.js']) {
        copyFileSync(join(BIN_DIR, f), join(pkgRoot, 'bin', f));
      }
      writeFileSync(
        join(pkgRoot, 'package.json'),
        JSON.stringify({ type: 'module', version: '1' }),
      );
      writeFileSync(
        join(pkgRoot, 'bin', 'native', `warm-linux-${process.arch}`, 'cleo-warm'),
        'NOT_AN_EXECUTABLE_BINARY',
      );
      installLauncher(pkgRoot, { platform: 'linux', heapMb: 512 });
      expect(existsSync(join(pkgRoot, 'bin', 'cleo-warm'))).toBe(false);
    });

    it('T15414 AC1: answers natively from linked git worktrees (root, subdir, CLEO_WORKTREE_ROOT, relative gitdir, nested .claude/worktrees) byte-identical to Node', () => {
      const wtProject = copySeededProject('t15414-wt-main');
      mkdirSync(join(wtProject, '.git/worktrees/wt-abs'), { recursive: true });
      mkdirSync(join(wtProject, '.git/worktrees/wt-rel'), { recursive: true });
      mkdirSync(join(wtProject, '.git/worktrees/wt-nested'), { recursive: true });

      // 1. External linked worktree carrying a seeded `.cleo/project-info.json` (like CLEO worktrees)
      //    and a nested subdirectory.
      const wtAbs = join(rootDir, 't15414-wt-abs');
      mkdirSync(join(wtAbs, 'packages/core'), { recursive: true });
      mkdirSync(join(wtAbs, '.cleo'), { recursive: true });
      copyFileSync(
        join(wtProject, '.cleo/project-info.json'),
        join(wtAbs, '.cleo/project-info.json'),
      );
      writeFileSync(join(wtAbs, '.git'), `gitdir: ${join(wtProject, '.git/worktrees/wt-abs')}\n`);

      // 2. External linked worktree using a relative gitdir (`worktree.useRelativePaths`).
      const wtRel = join(rootDir, 't15414-wt-rel');
      mkdirSync(wtRel, { recursive: true });
      writeFileSync(join(wtRel, '.git'), 'gitdir: ../t15414-wt-main/.git/worktrees/wt-rel\n');

      // 3. Nested worktree inside `<main>/.claude/worktrees/wt-nested` with no own `.cleo/`.
      const wtNested = join(wtProject, '.claude/worktrees/wt-nested');
      mkdirSync(wtNested, { recursive: true });
      writeFileSync(
        join(wtNested, '.git'),
        `gitdir: ${join(wtProject, '.git/worktrees/wt-nested')}\n`,
      );

      const sEnv = { CLEO_SESSION_ID: sessionId };
      const wtCases: Array<{
        label: string;
        cwd: string;
        args: string[];
        extraEnv?: Record<string, string>;
      }> = [
        { label: 'linked worktree root MVI', cwd: wtAbs, args: ['show', activeTaskId] },
        {
          label: 'linked worktree root --full',
          cwd: wtAbs,
          args: ['show', activeTaskId, '--full'],
        },
        {
          label: 'linked worktree subdir MVI',
          cwd: join(wtAbs, 'packages/core'),
          args: ['show', activeTaskId],
        },
        {
          label: 'linked worktree subdir --field withheld',
          cwd: join(wtAbs, 'packages/core'),
          args: ['show', activeTaskId, '--field', '/data/task/description'],
        },
        {
          label: 'linked worktree not-found',
          cwd: wtAbs,
          args: ['show', 'T999999'],
        },
        {
          label: 'CLEO_WORKTREE_ROOT pointing at linked worktree (cwd=worktree)',
          cwd: wtAbs,
          args: ['show', activeTaskId],
          extraEnv: { CLEO_WORKTREE_ROOT: wtAbs },
        },
        {
          label: 'CLEO_WORKTREE_ROOT pointing at linked worktree (cwd=main)',
          cwd: wtProject,
          args: ['show', activeTaskId],
          extraEnv: { CLEO_WORKTREE_ROOT: wtAbs },
        },
        {
          label: 'relative gitdir linked worktree',
          cwd: wtRel,
          args: ['show', activeTaskId],
        },
        {
          label: 'nested .claude/worktrees linked worktree',
          cwd: wtNested,
          args: ['show', activeTaskId],
        },
      ];

      for (const tc of wtCases) {
        const env = { ...sEnv, ...(tc.extraEnv ?? {}) };
        const nodeRes = runNode(tc.cwd, fixtureHome, tc.args, env);
        const nativeRes = runNativeStrict(tc.cwd, fixtureHome, tc.args, env);

        expect(nativeRes.status, `${tc.label} exit (stderr=${nativeRes.stderr})`).toBe(
          nodeRes.status,
        );
        expect(normalizeEnvelope(nativeRes.stdout), `${tc.label} byte parity`).toBe(
          normalizeEnvelope(nodeRes.stdout),
        );
      }
    }, 60_000);

    it('T15414 AC2 & AC4: matches Node terminal-binding precedence for tmux, iTerm, Terminal, Claude Code, Codex, CI, worktree, and CLEO_AGENT_ID, and falls back on write/unprovable cases', () => {
      const bindProject = copySeededProject('t15414-bindings');
      mkdirSync(join(bindProject, '.git/worktrees/wt-bound'), { recursive: true });
      mkdirSync(join(bindProject, '.git/worktrees/wt-agent'), { recursive: true });
      const wtBound = join(rootDir, 't15414-wt-bound');
      mkdirSync(join(wtBound, 'src'), { recursive: true });
      writeFileSync(
        join(wtBound, '.git'),
        `gitdir: ${join(bindProject, '.git/worktrees/wt-bound')}\n`,
      );
      const wtAgent = join(rootDir, 't15414-wt-agent');
      mkdirSync(wtAgent, { recursive: true });
      writeFileSync(
        join(wtAgent, '.git'),
        `gitdir: ${join(bindProject, '.git/worktrees/wt-agent')}\n`,
      );

      // Start one real session via Node CLI per terminal key source so every
      // `session_terminal_bindings` row is created by Node's own binding code.
      const startBoundSession = (
        cwd: string,
        name: string,
        env: Record<string, string>,
      ): string => {
        const res = runNode(
          cwd,
          fixtureHome,
          ['session', 'start', '--scope', 'global', '--name', name, '--agent', name],
          env,
        );
        expect(res.status, `session start ${name}: ${res.stderr} ${res.stdout}`).toBe(0);
        return (JSON.parse(res.stdout) as { data: { id: string } }).data.id;
      };

      const tmuxEnv = { TMUX: '/tmp/tmux-parity,100,0', TMUX_PANE: '%1' };
      const itermEnv = { ITERM_SESSION_ID: 'w0t0p0:ITERM-PARITY-1' };
      const termEnv = { TERM_SESSION_ID: 'TERM-PARITY-1' };
      const claudeEnv = { CLAUDE_CODE_SESSION_ID: 'claude-parity-1' };
      const codexEnv = { CODEX_THREAD_ID: 'codex-parity-1' };
      const ghaEnv = {
        GITHUB_RUN_ID: '555123',
        GITHUB_RUN_ATTEMPT: '2',
        GITHUB_JOB: 'native-parity',
      };
      const gitlabEnv = { CI_JOB_ID: '888456' };

      const sesTmux = startBoundSession(bindProject, 'tmux-sess', tmuxEnv);
      const sesIterm = startBoundSession(bindProject, 'iterm-sess', itermEnv);
      const sesTerm = startBoundSession(bindProject, 'term-sess', termEnv);
      const sesClaude = startBoundSession(bindProject, 'claude-sess', claudeEnv);
      const sesCodex = startBoundSession(bindProject, 'codex-sess', codexEnv);
      const sesGha = startBoundSession(bindProject, 'gha-sess', ghaEnv);
      const sesGitlab = startBoundSession(bindProject, 'gitlab-sess', gitlabEnv);
      const sesWorktree = startBoundSession(wtBound, 'worktree-sess', {});
      const sesAgentClaude = startBoundSession(bindProject, 'agent-claude-sess', {
        ...claudeEnv,
        CLEO_AGENT_ID: 'worker-alpha',
      });
      const sesAgentWt = startBoundSession(wtAgent, 'agent-wt-sess', {
        CLEO_AGENT_ID: 'worker-beta',
      });

      const parityCases: Array<{
        label: string;
        cwd: string;
        env: Record<string, string>;
        expectedSessionId: string | undefined;
        args?: string[];
      }> = [
        // Individual terminal key envs (AC2)
        { label: 'tmux bound', cwd: bindProject, env: tmuxEnv, expectedSessionId: sesTmux },
        { label: 'iTerm bound', cwd: bindProject, env: itermEnv, expectedSessionId: sesIterm },
        { label: 'Terminal bound', cwd: bindProject, env: termEnv, expectedSessionId: sesTerm },
        {
          label: 'Claude Code bound',
          cwd: bindProject,
          env: claudeEnv,
          expectedSessionId: sesClaude,
        },
        { label: 'Codex bound', cwd: bindProject, env: codexEnv, expectedSessionId: sesCodex },
        {
          label: 'GitHub Actions CI bound',
          cwd: bindProject,
          env: ghaEnv,
          expectedSessionId: sesGha,
        },
        {
          label: 'GitLab CI bound',
          cwd: bindProject,
          env: gitlabEnv,
          expectedSessionId: sesGitlab,
        },
        {
          label: 'linked worktree bound (root)',
          cwd: wtBound,
          env: {},
          expectedSessionId: sesWorktree,
        },
        {
          label: 'linked worktree bound (subdir)',
          cwd: join(wtBound, 'src'),
          env: {},
          expectedSessionId: sesWorktree,
        },
        {
          label: 'linked worktree bound not-found',
          cwd: wtBound,
          env: claudeEnv,
          expectedSessionId: sesWorktree,
          args: ['show', 'T999999'],
        },
        // Precedence combinations (AC2)
        {
          label: 'worktree beats Claude Code + tmux + iTerm',
          cwd: wtBound,
          env: { ...claudeEnv, ...tmuxEnv, ...itermEnv },
          expectedSessionId: sesWorktree,
        },
        {
          label: 'Claude Code beats tmux + iTerm',
          cwd: bindProject,
          env: { ...claudeEnv, ...tmuxEnv, ...itermEnv },
          expectedSessionId: sesClaude,
        },
        {
          label: 'tmux pane beats iTerm + Terminal',
          cwd: bindProject,
          env: { ...tmuxEnv, ...itermEnv, ...termEnv },
          expectedSessionId: sesTmux,
        },
        {
          label: 'unbound tmux pane never falls through to bound iTerm tab',
          cwd: bindProject,
          env: { TMUX: '/tmp/tmux-parity,100,0', TMUX_PANE: '%99', ...itermEnv },
          expectedSessionId: undefined,
        },
        {
          label: 'iTerm beats Terminal + GitHub Actions + GitLab CI',
          cwd: bindProject,
          env: { ...itermEnv, ...termEnv, ...ghaEnv, ...gitlabEnv },
          expectedSessionId: sesIterm,
        },
        {
          label: 'Terminal beats GitHub Actions + GitLab CI',
          cwd: bindProject,
          env: { ...termEnv, ...ghaEnv, ...gitlabEnv },
          expectedSessionId: sesTerm,
        },
        {
          label: 'GitHub Actions beats GitLab CI',
          cwd: bindProject,
          env: { ...ghaEnv, ...gitlabEnv },
          expectedSessionId: sesGha,
        },
        // Agent qualification (CLEO_AGENT_ID)
        {
          label: 'CLEO_AGENT_ID + Claude Code resolves agent session',
          cwd: bindProject,
          env: { ...claudeEnv, CLEO_AGENT_ID: 'worker-alpha' },
          expectedSessionId: sesAgentClaude,
        },
        {
          label: 'unbound CLEO_AGENT_ID + Claude Code never falls through to shared Claude session',
          cwd: bindProject,
          env: { ...claudeEnv, CLEO_AGENT_ID: 'worker-unbound' },
          expectedSessionId: undefined,
        },
        {
          label: 'CLEO_AGENT_ID + linked worktree resolves worktree agent session',
          cwd: wtAgent,
          env: { CLEO_AGENT_ID: 'worker-beta' },
          expectedSessionId: sesAgentWt,
        },
      ];

      for (const tc of parityCases) {
        const args = tc.args ?? ['show', activeTaskId];
        const nodeRes = runNode(tc.cwd, fixtureHome, args, tc.env);
        const nativeRes = runNativeStrict(tc.cwd, fixtureHome, args, tc.env);

        expect(nativeRes.status, `${tc.label} exit (stderr=${nativeRes.stderr})`).toBe(
          nodeRes.status,
        );
        expect(normalizeEnvelope(nativeRes.stdout), `${tc.label} byte parity`).toBe(
          normalizeEnvelope(nodeRes.stdout),
        );
        const parsed = JSON.parse(nativeRes.stdout) as { meta: { sessionId?: string } };
        expect(parsed.meta.sessionId, `${tc.label} resolved sessionId`).toBe(tc.expectedSessionId);
      }

      // AC4: Unbound provider over an adoptable human iTerm session triggers a
      // provider-adoption write in Node -> native MUST fall back to Node.
      const adoptEnv = {
        CLAUDE_CODE_SESSION_ID: 'claude-adopts-iterm',
        ...itermEnv,
      };
      const adoptSpy = runNativeWithFallbackSpy(bindProject, fixtureHome, ['show', activeTaskId], {
        CLEO_NATIVE: '1',
        ...adoptEnv,
      });
      expect(adoptSpy.status, 'provider adoption over human tab must fall back').toBe(91);

      // T15661: two provider ids mean nested harnesses. Only Node's ancestry walk
      // tells whose is whose, and here nothing proves it: no bound session.
      const nestedEnv = { ...claudeEnv, ...codexEnv };
      const nestedSpy = runNativeWithFallbackSpy(bindProject, fixtureHome, ['show', activeTaskId], {
        CLEO_NATIVE: '1',
        ...nestedEnv,
      });
      expect(nestedSpy.status, 'nested harness ids must fall back').toBe(91);
      const nestedNode = runNode(bindProject, fixtureHome, ['show', activeTaskId], nestedEnv);
      const nestedMeta = (JSON.parse(nestedNode.stdout) as { meta: { sessionId?: string } }).meta;
      expect(nestedMeta.sessionId, 'an unproven harness names no session').toBeUndefined();

      // AC4: A session with a DEAD `harness:` process-anchored binding row
      // (proven gone) MUST fall back so Node runs crash-resume / mismatch checks.
      const db = new DatabaseSync(join(bindProject, '.cleo/cleo.db')); // db-open-allowed: test fixture seeding
      db.prepare(
        `INSERT INTO session_terminal_bindings (binding_key, key_source, key_kind, session_id, bound_by_provider)
         VALUES (?, 'process', 'harness', ?, 1)`,
      ).run(
        `harness:claude:999999@Mon Dec 21 00:00:00 2026|env:CLAUDE_CODE_SESSION_ID=${claudeEnv.CLAUDE_CODE_SESSION_ID}`,
        sesClaude,
      );
      db.close();

      const procSpy = runNativeWithFallbackSpy(bindProject, fixtureHome, ['show', activeTaskId], {
        CLEO_NATIVE: '1',
        ...claudeEnv,
      });
      expect(procSpy.status, 'session with dead process-anchored binding must fall back').toBe(91);

      // T15427 AC1 & AC3: live `harness:` process bindings (provider, Codex,
      // worktree, crash-resume history, recycled PID, ended session,
      // liveness-unknown human binding, and unset/empty HOME).
      const liveLstart = spawnSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], {
        encoding: 'utf8',
        env: { ...process.env, TZ: 'UTC', LC_ALL: 'C', LANG: 'C' },
      })
        .stdout.trim()
        .replace(/\s+/g, ' ');
      expect(liveLstart.length).toBeGreaterThan(0);

      const hClaudeEnv = { CLAUDE_CODE_SESSION_ID: 't15427-live-claude' };
      const hCodexEnv = { CODEX_THREAD_ID: 't15427-live-codex' };
      const hRecycledEnv = { CLAUDE_CODE_SESSION_ID: 't15427-recycled-claude' };
      const hEndedEnv = { CLAUDE_CODE_SESSION_ID: 't15427-ended-claude' };
      const hKeptEnv = { CLAUDE_CODE_SESSION_ID: 't15427-kept-claude' };

      const sesHClaude = startBoundSession(bindProject, 't15427-claude', hClaudeEnv);
      const sesHCodex = startBoundSession(bindProject, 't15427-codex', hCodexEnv);
      const sesHRecycled = startBoundSession(bindProject, 't15427-recycled', hRecycledEnv);
      const sesHEnded = startBoundSession(bindProject, 't15427-ended', hEndedEnv);
      const sesHKept = startBoundSession(bindProject, 't15427-kept', hKeptEnv);

      // End sesHEnded via the real CLI, then attach a live harness row to verify ended parity.
      const endRes = runNode(
        bindProject,
        fixtureHome,
        ['session', 'end', '--session', sesHEnded],
        hEndedEnv,
      );
      expect(endRes.status, endRes.stderr + endRes.stdout).toBe(0);

      const hDb = new DatabaseSync(join(bindProject, '.cleo/cleo.db')); // db-open-allowed: test fixture seeding
      const insertHarness = hDb.prepare(
        `INSERT OR REPLACE INTO session_terminal_bindings
           (binding_key, key_source, key_kind, session_id, bound_by_provider)
         VALUES (?, ?, ?, ?, ?)`,
      );
      // Live Claude session (with an older dead harness row from an earlier resume too).
      insertHarness.run(
        `harness:claude:999998@Mon Dec 21 00:00:00 2026|env:CLAUDE_CODE_SESSION_ID=${hClaudeEnv.CLAUDE_CODE_SESSION_ID}`,
        'process',
        'harness',
        sesHClaude,
        1,
      );
      insertHarness.run(
        `harness:claude:${process.pid}@${liveLstart}|env:CLAUDE_CODE_SESSION_ID=${hClaudeEnv.CLAUDE_CODE_SESSION_ID}`,
        'process',
        'harness',
        sesHClaude,
        1,
      );
      // Live Codex session.
      insertHarness.run(
        `harness:codex:${process.pid}@${liveLstart}|env:CODEX_THREAD_ID=${hCodexEnv.CODEX_THREAD_ID}`,
        'process',
        'harness',
        sesHCodex,
        1,
      );
      // Live harness row attached to the linked-worktree session.
      insertHarness.run(
        `harness:claude:${process.pid}@${liveLstart}|env:CLAUDE_CODE_SESSION_ID=wt-live-h`,
        'process',
        'harness',
        sesWorktree,
        1,
      );
      // Recycled PID (live PID, wrong start time) -> proven gone -> must fall back.
      insertHarness.run(
        `harness:claude:${process.pid}@Mon Dec 21 00:00:00 2026|env:CLAUDE_CODE_SESSION_ID=${hRecycledEnv.CLAUDE_CODE_SESSION_ID}`,
        'process',
        'harness',
        sesHRecycled,
        1,
      );
      // Ended session with a live harness row -> unbound natively.
      insertHarness.run(
        `env:CLAUDE_CODE_SESSION_ID=${hEndedEnv.CLAUDE_CODE_SESSION_ID}`,
        'CLAUDE_CODE_SESSION_ID',
        'provider',
        sesHEnded,
        1,
      );
      insertHarness.run(
        `harness:claude:${process.pid}@${liveLstart}|env:CLAUDE_CODE_SESSION_ID=${hEndedEnv.CLAUDE_CODE_SESSION_ID}`,
        'process',
        'harness',
        sesHEnded,
        1,
      );
      // Dead harness row + unjudged human tab binding (bound_by_provider=0) -> liveness-unknown -> native.
      insertHarness.run(
        `harness:claude:999997@Mon Dec 21 00:00:00 2026|env:CLAUDE_CODE_SESSION_ID=${hKeptEnv.CLAUDE_CODE_SESSION_ID}`,
        'process',
        'harness',
        sesHKept,
        1,
      );
      insertHarness.run(
        'env:ITERM_SESSION_ID=t15427-human-keep',
        'ITERM_SESSION_ID',
        'terminal',
        sesHKept,
        0,
      );
      hDb.close();

      for (const tc of [
        {
          label: 'T15427 live Claude harness binding (with older dead row)',
          cwd: bindProject,
          env: hClaudeEnv,
          expectedSessionId: sesHClaude,
        },
        {
          label: 'T15427 live Codex harness binding',
          cwd: bindProject,
          env: hCodexEnv,
          expectedSessionId: sesHCodex,
        },
        {
          label: 'T15427 live harness binding on linked worktree',
          cwd: wtBound,
          env: {},
          expectedSessionId: sesWorktree,
        },
        {
          label: 'T15427 ended session with live harness binding',
          cwd: bindProject,
          env: hEndedEnv,
          expectedSessionId: undefined,
        },
        {
          label: 'T15427 dead harness + unjudged human tab binding (liveness-unknown)',
          cwd: bindProject,
          env: hKeptEnv,
          expectedSessionId: sesHKept,
        },
      ]) {
        const nodeRes = runNode(tc.cwd, fixtureHome, ['show', activeTaskId], tc.env);
        const nativeRes = runNativeStrict(tc.cwd, fixtureHome, ['show', activeTaskId], tc.env);
        expect(nativeRes.status, `${tc.label} exit (stderr=${nativeRes.stderr})`).toBe(
          nodeRes.status,
        );
        expect(normalizeEnvelope(nativeRes.stdout), `${tc.label} byte parity`).toBe(
          normalizeEnvelope(nodeRes.stdout),
        );
        const parsed = JSON.parse(nativeRes.stdout) as { meta: { sessionId?: string } };
        expect(parsed.meta.sessionId, `${tc.label} sessionId`).toBe(tc.expectedSessionId);
      }

      // Recycled PID must fall back (spy=91) and produce byte-identical Node output on real fallback.
      const recycledSpy = runNativeWithFallbackSpy(
        bindProject,
        fixtureHome,
        ['show', activeTaskId],
        { CLEO_NATIVE: '1', ...hRecycledEnv },
      );
      expect(recycledSpy.status, 'recycled PID must fall back to Node').toBe(91);
      const recycledNode = runNode(bindProject, fixtureHome, ['show', activeTaskId], hRecycledEnv);
      const recycledReal = runNativeWithRealFallback(
        bindProject,
        fixtureHome,
        ['show', activeTaskId],
        hRecycledEnv,
      );
      expect(recycledReal.status).toBe(recycledNode.status);
      expect(normalizeEnvelope(recycledReal.stdout)).toBe(normalizeEnvelope(recycledNode.stdout));

      // T15427 MEDIUM-1: Real OwnHarness path (`cleo` spawned directly under a named
      // `claude.js` ancestor so `programName` resolves to `claude` in both Node and Rust).
      // Verifies both: (a) recorded OwnHarness row answers natively byte-for-byte with
      // identical `session_terminal_bindings` rows; (b) unrecorded OwnHarness row falls
      // back to Node so Node records the `harness:claude:<pid>@<lstart>` row.
      const claudeScriptPath = join(rootDir, 'claude.js');
      writeFileSync(
        claudeScriptPath,
        [
          "const { spawnSync } = require('node:child_process');",
          'const spec = JSON.parse(process.env.T15427_HARNESS_SPEC);',
          'const results = [];',
          'for (const step of spec.steps) {',
          '  const r = spawnSync(step.cmd, step.args, { cwd: step.cwd, env: step.env, encoding: "utf8", timeout: 30000 });',
          '  results.push({ label: step.label, status: r.status, stdout: r.stdout, stderr: r.stderr });',
          '}',
          'const lstart = spawnSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8", env: { ...process.env, TZ: "UTC", LC_ALL: "C", LANG: "C" } }).stdout.trim().replace(/\\s+/g, " ");',
          'process.stdout.write(JSON.stringify({ pid: process.pid, lstart, results }));',
        ].join('\n'),
        { mode: 0o755 },
      );

      const ownHarnessEnv = { CLAUDE_CODE_SESSION_ID: 't15427-own-harness-1' };
      const cli = nodeCli as NonNullable<typeof nodeCli>;
      const ownHarnessRun = spawnSync(process.execPath, [claudeScriptPath], {
        cwd: bindProject,
        env: {
          ...process.env,
          T15427_HARNESS_SPEC: JSON.stringify({
            steps: [
              // 1. Start session directly under `claude.js` -> Node writes exact OwnHarness row.
              {
                label: 'start',
                cmd: cli.cmd,
                args: [
                  ...cli.prefixArgs,
                  'session',
                  'start',
                  '--scope',
                  'global',
                  '--name',
                  't15427-own-harness',
                ],
                cwd: bindProject,
                env: baseEnv(fixtureHome, ownHarnessEnv),
              },
              // 2. Native strict (fake node) answers from the OwnHarness branch with exit 0.
              {
                label: 'native',
                cmd: nativeBin as string,
                args: ['show', activeTaskId],
                cwd: bindProject,
                env: baseEnv(fixtureHome, {
                  CLEO_NATIVE: '1',
                  CLEO_WARM_DIRECT: BIN_DIR,
                  PATH: `${fakeNodeDir}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
                  ...ownHarnessEnv,
                }),
              },
              // 3. Direct Node answers identically.
              {
                label: 'node',
                cmd: cli.cmd,
                args: [...cli.prefixArgs, 'show', activeTaskId],
                cwd: bindProject,
                env: baseEnv(fixtureHome, ownHarnessEnv),
              },
            ],
          }),
        },
        encoding: 'utf8',
        timeout: 45_000,
      });
      expect(ownHarnessRun.status, ownHarnessRun.stderr).toBe(0);
      const ownPayload = JSON.parse(ownHarnessRun.stdout) as {
        pid: number;
        lstart: string;
        results: Array<{ label: string; status: number | null; stdout: string; stderr: string }>;
      };
      const [ownStart, ownNative, ownNode] = ownPayload.results;
      expect(ownStart?.status, ownStart?.stderr).toBe(0);
      const sesOwnHarness = (JSON.parse(ownStart!.stdout) as { data: { id: string } }).data.id;
      expect(ownNative?.status, `OwnHarness native stderr=${ownNative?.stderr}`).toBe(0);
      expect(ownNode?.status, `OwnHarness node stderr=${ownNode?.stderr}`).toBe(0);
      expect(normalizeEnvelope(ownNative!.stdout), 'OwnHarness byte parity').toBe(
        normalizeEnvelope(ownNode!.stdout),
      );
      expect(JSON.parse(ownNative!.stdout).meta.sessionId).toBe(sesOwnHarness);

      // Verify the exact OwnHarness binding row exists and neither call added unexpected rows.
      const ownCheckDb = new DatabaseSync(join(bindProject, '.cleo/cleo.db'), { readOnly: true }); // db-open-allowed: verify OwnHarness binding rows
      const ownRows = ownCheckDb
        .prepare(
          'SELECT binding_key, key_source, key_kind, session_id, bound_by_provider FROM session_terminal_bindings WHERE session_id = ? ORDER BY binding_key',
        )
        .all(sesOwnHarness) as Array<{
        binding_key: string;
        key_source: string;
        key_kind: string;
        session_id: string;
        bound_by_provider: number;
      }>;
      ownCheckDb.close();
      expect(ownRows).toEqual([
        {
          binding_key: `env:CLAUDE_CODE_SESSION_ID=${ownHarnessEnv.CLAUDE_CODE_SESSION_ID}`,
          key_source: 'CLAUDE_CODE_SESSION_ID',
          key_kind: 'provider',
          session_id: sesOwnHarness,
          bound_by_provider: 1,
        },
        {
          binding_key: `harness:claude:${ownPayload.pid}@${ownPayload.lstart}|env:CLAUDE_CODE_SESSION_ID=${ownHarnessEnv.CLAUDE_CODE_SESSION_ID}`,
          key_source: 'process',
          key_kind: 'harness',
          session_id: sesOwnHarness,
          bound_by_provider: 1,
        },
      ]);

      // Unrecorded OwnHarness ancestor (new claude.js PID resuming existing session):
      // native must fall back (`harness-record-write`, spy=91) so Node records its new harness row.
      const unrecordedRun = spawnSync(process.execPath, [claudeScriptPath], {
        cwd: bindProject,
        env: {
          ...process.env,
          T15427_HARNESS_SPEC: JSON.stringify({
            steps: [
              {
                label: 'spy',
                cmd: nativeBin as string,
                args: ['show', activeTaskId],
                cwd: bindProject,
                env: baseEnv(fixtureHome, {
                  CLEO_NATIVE: '1',
                  CLEO_WARM_DIRECT: BIN_DIR,
                  PATH: `${fakeNodeDir}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
                  ...ownHarnessEnv,
                }),
              },
              {
                label: 'real',
                cmd: nativeBin as string,
                args: ['show', activeTaskId],
                cwd: bindProject,
                env: baseEnv(fixtureHome, {
                  CLEO_NATIVE: '1',
                  CLEO_WARM_DIRECT: cli.directBinDir,
                  PATH: `${realNodeDir}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
                  ...ownHarnessEnv,
                }),
              },
            ],
          }),
        },
        encoding: 'utf8',
        timeout: 45_000,
      });
      expect(unrecordedRun.status, unrecordedRun.stderr).toBe(0);
      const unrecPayload = JSON.parse(unrecordedRun.stdout) as {
        pid: number;
        lstart: string;
        results: Array<{ label: string; status: number | null; stdout: string; stderr: string }>;
      };
      expect(unrecPayload.results[0]?.status, 'unrecorded OwnHarness must fall back').toBe(91);
      expect(unrecPayload.results[1]?.status, unrecPayload.results[1]?.stderr).toBe(0);
      const unrecCheckDb = new DatabaseSync(join(bindProject, '.cleo/cleo.db'), { readOnly: true }); // db-open-allowed: verify Node fallback recorded new OwnHarness row
      const recordedNewRow = unrecCheckDb
        .prepare('SELECT binding_key FROM session_terminal_bindings WHERE binding_key = ?')
        .get(
          `harness:claude:${unrecPayload.pid}@${unrecPayload.lstart}|env:CLAUDE_CODE_SESSION_ID=${ownHarnessEnv.CLAUDE_CODE_SESSION_ID}`,
        ) as { binding_key: string } | undefined;
      unrecCheckDb.close();
      expect(recordedNewRow).toBeDefined();

      // AC3: unset HOME and empty HOME="" must fall back to Node and match byte-for-byte.
      const envWithoutHome = baseEnv(fixtureHome, {
        CLEO_NATIVE: '1',
        CLEO_WARM_DIRECT: BIN_DIR,
        PATH: `${fakeNodeDir}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
      });
      delete envWithoutHome.HOME;
      const unsetHomeSpy = spawnSync(nativeBin as string, ['show', activeTaskId], {
        cwd: bindProject,
        env: envWithoutHome,
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(unsetHomeSpy.status, 'unset HOME must fall back to Node').toBe(91);
      const emptyHomeSpy = runNativeWithFallbackSpy(
        bindProject,
        fixtureHome,
        ['show', activeTaskId],
        { CLEO_NATIVE: '1', HOME: '' },
      );
      expect(emptyHomeSpy.status, 'empty HOME must fall back to Node').toBe(91);
    }, 90_000);
  },
);
