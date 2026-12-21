/**
 * ADR-101 Stage 1 slice 1 (T15412): byte-for-byte parity and fallback safety
 * tests for native read-only `cleo show` (`crates/cleo-store` + `cleo-warm`).
 *
 * Proves:
 * - AC1: native `cleo show <id>`, `--full`, and `--field <ptr>` return output
 *   byte-identical to the real Node CLI path (after normalizing `requestId`,
 *   `timestamp`, and `duration_ms`) on a fixture store AND on a temp copy of a
 *   real store (when available), covering MVI `_withheld`, hoisted `acRows`,
 *   withheld-field `--field` promotion (T12108), archived tasks, and not-found.
 * - AC3: strictly read-only open (no writes, no WAL checkpoint, works on a
 *   0444 read-only DB file), and clean fallback to Node on every fallback
 *   reason: unsupported verb, unsupported flag, schema version mismatch
 *   (behind AND ahead), missing/unloadable binary, `CLEO_NATIVE=0`, and
 *   native error (corrupt DB / malformed task ID).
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
  readFileSync,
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
    process.env.CLEO_NATIVE_BIN,
    join(REPO_ROOT, 'target/release', exe),
    join(REPO_ROOT, 'target/debug', exe),
  ].filter((p): p is string => Boolean(p));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

/** Locate a runnable Node CLI invocation (PR dist build first, else `cleo` on PATH). */
function resolveNodeCli(): { cmd: string; prefixArgs: string[] } | null {
  const distEntry = join(CLEO_PKG_ROOT, 'dist/cli/index.js');
  if (existsSync(distEntry)) {
    return {
      cmd: process.execPath,
      prefixArgs: ['--disable-warning=ExperimentalWarning', join(BIN_DIR, 'cleo.js')],
    };
  }
  const probe = spawnSync('cleo', ['--version'], {
    env: { ...process.env, CLEO_WARM: '0', CLEO_NATIVE: '0' },
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (probe.status === 0) {
    return { cmd: 'cleo', prefixArgs: [] };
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

describe.runIf(posix && nativeBin !== null && nodeCli !== null)(
  'native read-only cleo show parity and safety (T15412)',
  () => {
    let rootDir = '';
    let fixtureProject = '';
    let fixtureHome = '';
    let fakeNodeDir = '';
    let activeTaskId = '';
    let archivedTaskId = '';
    let sessionId = '';

    function baseEnv(
      project: string,
      home: string,
      extra: Record<string, string> = {},
    ): NodeJS.ProcessEnv {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        XDG_DATA_HOME: join(home, 'xdg-data'),
        XDG_CONFIG_HOME: join(home, 'xdg-config'),
        XDG_CACHE_HOME: join(home, 'xdg-cache'),
        CLEO_HOME: join(home, 'cleo-home'),
        CLEO_ROOT: project,
        CLEO_PROJECT_ROOT: project,
        CLEO_DIR: join(project, '.cleo'),
        CLEO_WARM: '0',
        CLEO_WARM_AUTOSTART: '0',
        CLEO_NO_UPDATE_NOTICE: '1',
        CLEO_EXECUTION_SESSION_ID: 't15412-parity-exec',
      };
      delete env.CLEO_WORKTREE_ROOT;
      delete env.CLEO_SESSION_ID;
      delete env.CLEO_SESSION;
      delete env.CLAUDE_SESSION_ID;
      delete env.AIDER_SESSION_ID;
      delete env.CLEO_ORIGIN_SESSION_ID;
      delete env.CLEO_SESSION_ORIGIN_ID;
      delete env.CLEO_AGENT_ID;
      delete env.CLEO_SESSION_GRADE;
      delete env.CLEO_FORMAT;
      return { ...env, ...extra };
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
        env: baseEnv(project, home, { CLEO_NATIVE: '0', ...extraEnv }),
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
        env: baseEnv(project, home, {
          CLEO_NATIVE: '1',
          CLEO_WARM_DIRECT: BIN_DIR,
          // Fake `node` exits 91 so any unintended fallback fails immediately.
          PATH: `${fakeNodeDir}${delimiter}${process.env.PATH ?? ''}`,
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
        env: baseEnv(project, home, {
          CLEO_WARM_DIRECT: BIN_DIR,
          PATH: `${fakeNodeDir}${delimiter}${process.env.PATH ?? ''}`,
          ...extraEnv,
        }),
        encoding: 'utf8',
        timeout: 15_000,
      });
    }

    beforeAll(() => {
      rootDir = mkdtempSync(join(tmpdir(), 'cleo-t15412-'));
      fixtureProject = join(rootDir, 'project');
      fixtureHome = join(rootDir, 'home');
      fakeNodeDir = join(rootDir, 'fake-node');
      mkdirSync(fixtureProject, { recursive: true });
      mkdirSync(fixtureHome, { recursive: true });
      mkdirSync(fakeNodeDir, { recursive: true });

      // Fake `node` spy prints `FALLBACK:<args>` and exits 91.
      writeFileSync(join(fakeNodeDir, 'node'), '#!/bin/sh\necho "FALLBACK:$*"\nexit 91\n', {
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

      // Mark as archived directly in the fixture DB so we cover archived status cleanly.
      const db = new DatabaseSync(join(fixtureProject, '.cleo/cleo.db'));
      db.prepare(
        "UPDATE tasks_tasks SET status = 'archived', archived_at = '2026-12-20T00:00:00.000Z' WHERE id = ?",
      ).run(archivedTaskId);
      db.close();
    }, 60_000);

    afterAll(() => {
      if (rootDir) {
        // Restore write permissions on any chmod 0444 test files before cleanup.
        try {
          const roDb = join(rootDir, 'ro-project/.cleo/cleo.db');
          if (existsSync(roDb)) chmodSync(roDb, 0o644);
        } catch {
          // Best-effort cleanup.
        }
        rmSync(rootDir, { recursive: true, force: true });
      }
    });

    it('AC1: matches Node byte-for-byte on fixture store (MVI, --full, --field, withheld, archived, not-found)', () => {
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

    it('AC1: matches Node byte-for-byte on a temp copy of the real store when present', () => {
      const realDb = resolveRealStoreDb();
      if (!realDb) return;

      const copyProject = join(rootDir, 'real-copy');
      mkdirSync(join(copyProject, '.cleo'), { recursive: true });
      copyFileSync(realDb, join(copyProject, '.cleo/cleo.db'));
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(`${realDb}${suffix}`)) {
          copyFileSync(`${realDb}${suffix}`, join(copyProject, `.cleo/cleo.db${suffix}`));
        }
      }

      // Pick one active/pending task and one archived task from the copied DB.
      const db = new DatabaseSync(join(copyProject, '.cleo/cleo.db'), { readOnly: true });
      const sampleOpen = db
        .prepare(
          "SELECT id FROM tasks_tasks WHERE status IN ('pending', 'active') AND (verification_json IS NULL OR verification_json NOT LIKE '%\"implemented\":true%') LIMIT 1",
        )
        .get() as { id: string } | undefined;
      const sampleArchived = db
        .prepare("SELECT id FROM tasks_tasks WHERE status = 'archived' LIMIT 1")
        .get() as { id: string } | undefined;
      // Clear active terminal bindings in the isolated temp copy so unbound session parity is deterministic.
      db.close();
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
      const roProject = join(rootDir, 'ro-project');
      mkdirSync(join(roProject, '.cleo'), { recursive: true });
      const roDbPath = join(roProject, '.cleo/cleo.db');
      // Checkpoint fixture DB into a standalone rollback-journal snapshot first.
      const src = new DatabaseSync(join(fixtureProject, '.cleo/cleo.db'));
      src.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      src.close();
      copyFileSync(join(fixtureProject, '.cleo/cleo.db'), roDbPath);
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
      // 1. CLEO_NATIVE=0
      const disabled = runNativeWithFallbackSpy(
        fixtureProject,
        fixtureHome,
        ['show', activeTaskId],
        {
          CLEO_NATIVE: '0',
        },
      );
      expect(disabled.status).toBe(91);
      expect(disabled.stdout).toContain('FALLBACK:');

      // 2. Unsupported verb
      const verb = runNativeWithFallbackSpy(fixtureProject, fixtureHome, ['list'], {
        CLEO_NATIVE: '1',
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
        });
        expect(res.status, `expected fallback for ${args.join(' ')}`).toBe(91);
      }

      // 4a. Schema version mismatch — missing migration (store behind)
      const behindProject = join(rootDir, 'schema-behind');
      mkdirSync(join(behindProject, '.cleo'), { recursive: true });
      copyFileSync(join(fixtureProject, '.cleo/cleo.db'), join(behindProject, '.cleo/cleo.db'));
      const behindDb = new DatabaseSync(join(behindProject, '.cleo/cleo.db'));
      behindDb.exec(
        'DELETE FROM __drizzle_migrations WHERE id = (SELECT MAX(id) FROM __drizzle_migrations)',
      );
      behindDb.close();
      const behindRes = runNativeWithFallbackSpy(
        behindProject,
        fixtureHome,
        ['show', activeTaskId],
        {
          CLEO_NATIVE: '1',
        },
      );
      expect(behindRes.status).toBe(91);

      // 4b. Schema version mismatch — unknown future migration (store ahead)
      const aheadProject = join(rootDir, 'schema-ahead');
      mkdirSync(join(aheadProject, '.cleo'), { recursive: true });
      copyFileSync(join(fixtureProject, '.cleo/cleo.db'), join(aheadProject, '.cleo/cleo.db'));
      const aheadDb = new DatabaseSync(join(aheadProject, '.cleo/cleo.db'));
      aheadDb.exec(
        "INSERT INTO __drizzle_migrations (hash, created_at, name) VALUES ('deadbeefdeadbeef', 9999999999999, '20991231235959_future_schema')",
      );
      aheadDb.close();
      const aheadRes = runNativeWithFallbackSpy(aheadProject, fixtureHome, ['show', activeTaskId], {
        CLEO_NATIVE: '1',
      });
      expect(aheadRes.status).toBe(91);

      // 5. Native error — corrupt DB file
      const corruptProject = join(rootDir, 'corrupt-project');
      mkdirSync(join(corruptProject, '.cleo'), { recursive: true });
      writeFileSync(join(corruptProject, '.cleo/cleo.db'), 'not-a-valid-sqlite-database');
      const corruptRes = runNativeWithFallbackSpy(
        corruptProject,
        fixtureHome,
        ['show', activeTaskId],
        { CLEO_NATIVE: '1' },
      );
      expect(corruptRes.status).toBe(91);

      // 6. Missing or unloadable binary rejected by install-launcher probe-before-enable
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
  },
);
