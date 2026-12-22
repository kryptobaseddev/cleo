/**
 * T12460 — a CLEO worktree reads and writes its PARENT project's store.
 *
 * Before T12460 a `cleo` command run inside an orchestrate worktree resolved
 * the worktree's own `.cleo/` (the nearest-`.cleo` walk and the
 * `CLEO_WORKTREE_ROOT` scope both won before the gitlink step). The store
 * opened empty, `autoRecoverFromBackup` copied the parent's newest snapshot in,
 * and every write from the worktree landed in a copy nothing merges back.
 *
 * The fixture is a real `git worktree add` checkout of an initialised parent,
 * carrying the `.cleo/project-info.json` that `createWorktree` seeds (T11033).
 *
 * @task T12460
 */

import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendContractViolation } from '../../audit.js';
import { autoPruneAuditLog } from '../../audit-prune.js';
import { createJsonlDecisionAudit } from '../../decide/audit.js';
import { scanWorktreeStores } from '../../doctor/worktree-stores.js';
import { generateContextAwareContent, writeMemoryBridge } from '../../memory/memory-bridge.js';
import {
  getCleoDirAbsolute,
  getProjectRoot,
  resolveCleoDir,
  resolveStoreCleoDir,
  runWithWorktreeScopeFromEnv,
  worktreeScope,
} from '../../paths.js';
import { retiredWorktreeRoot } from '../../project-scope.js';
import { getReceiptsAuditPath, openAgentSession } from '../../sessions/agent-session-adapter.js';
import {
  requestSessionEndSnapshot,
  snapshotAfterSessionEnd,
} from '../../sessions/session-end-snapshot.js';
import { appendForceBypassLine, appendGateAuditLine } from '../../tasks/gate-audit.js';
import { mergeSweepStoreRoot } from '../../tasks/merge-close.js';
import { appendWorktreeAuditEntry } from '../../worktree/audit.js';
import { getTaskAccessor } from '../data-accessor.js';
import {
  openDualScopeDb,
  openDualScopeDbAtPath,
  resolveDualScopeDbPath,
} from '../dual-scope-db.js';
import { CleoBlobStore } from '../llmtxt-blob-adapter.js';
import { bindBrainDomain } from '../memory-sqlite.js';
import { openCleoDb } from '../open-cleo-db.js';
import { autoRecoverFromBackup, resetDbState } from '../sqlite.js';
import { vacuumIntoBackupAll } from '../sqlite-backup.js';

/** Captures detached spawns once armed; every other child process is real. */
const spawned = vi.hoisted(() => ({
  armed: false,
  calls: [] as Array<{ args: readonly string[]; cwd: unknown; env: NodeJS.ProcessEnv }>,
}));
vi.mock('node:child_process', async (importActual) => {
  const actual = await importActual<typeof import('node:child_process')>();
  const spawn = (
    command: string,
    args: readonly string[],
    options: import('node:child_process').SpawnOptions,
  ): import('node:child_process').ChildProcess => {
    if (!spawned.armed) return actual.spawn(command, args, options);
    spawned.calls.push({ args, cwd: options.cwd, env: options.env ?? {} });
    return actual.spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  };
  return { ...actual, spawn };
});

/** The detached worker resolves its compiled entry, so its spawn needs a built dist. */
const WORKER_ENTRY_BUILT = existsSync(
  join(import.meta.dirname, '../../../dist/sessions/session-end-snapshot-entry.js'),
);

/** Fixture layout: an initialised parent project and one linked worktree. */
interface Fixture {
  readonly tmp: string;
  readonly parent: string;
  readonly worktree: string;
  readonly worktreeBase: string;
}

const fixtures: string[] = [];

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

/** List every SQLite-ish file directly under a directory. */
function dbFilesUnder(dir: string): string[] {
  try {
    return readdirSync(dir).filter(
      (n) => n.endsWith('.db') || n.includes('.db-') || n.endsWith('.bak'),
    );
  } catch {
    return [];
  }
}

function makeFixture(): Fixture {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-t12460-')));
  fixtures.push(tmp);
  const parent = join(tmp, 'parent');
  const worktreeBase = join(tmp, 'xdg', 'cleo', 'worktrees', 'hash');
  const worktree = join(worktreeBase, 'T12460');

  mkdirSync(join(parent, '.cleo'), { recursive: true });
  const info = JSON.stringify({ projectId: 'proj-t12460', projectHash: 'hash-t12460' });
  writeFileSync(join(parent, '.cleo', 'project-info.json'), info);
  writeFileSync(join(parent, 'README.md'), '# parent\n');
  git(parent, ['init', '-b', 'main']);
  git(parent, ['config', 'user.email', 'cleo@example.test']);
  git(parent, ['config', 'user.name', 'Cleo Test']);
  git(parent, ['add', 'README.md']);
  git(parent, ['commit', '-m', 'initial']);
  git(parent, ['worktree', 'add', '-b', 'task/T12460', worktree, 'main']);

  // What createWorktree seeds for identity inheritance (T11033).
  mkdirSync(join(worktree, '.cleo'), { recursive: true });
  writeFileSync(join(worktree, '.cleo', 'project-info.json'), info);
  mkdirSync(join(worktree, 'packages', 'x'), { recursive: true });
  return { tmp, parent, worktree, worktreeBase };
}

beforeEach(() => {
  // Exercise the fixture itself, not the setup file's safe-project pins.
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_PROJECT_ROOT', undefined);
  vi.stubEnv('CLEO_WORKTREE_ROOT', undefined);
  vi.stubEnv('CLEO_ALLOW_WORKTREE_DB_CREATE', undefined);
  resetDbState();
});

afterEach(() => {
  resetDbState();
  spawned.armed = false;
  spawned.calls.length = 0;
  vi.unstubAllEnvs();
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('T12460 — worktree store resolution', () => {
  it('resolves the parent .cleo from the worktree root, a subdirectory, and the worktree scope', () => {
    const f = makeFixture();
    const parentCleo = join(f.parent, '.cleo');

    expect(resolveCleoDir(f.worktree)).toBe(parentCleo);
    expect(resolveCleoDir(join(f.worktree, 'packages', 'x'))).toBe(parentCleo);
    expect(resolveDualScopeDbPath('project', f.worktree)).toBe(join(parentCleo, 'cleo.db'));

    // CLEO_WORKTREE_ROOT reaches resolution through this scope (runWithWorktreeScopeFromEnv).
    worktreeScope.run({ worktreeRoot: f.worktree, projectHash: 'hash' }, () => {
      expect(resolveCleoDir()).toBe(parentCleo);
      expect(resolveDualScopeDbPath('project')).toBe(join(parentCleo, 'cleo.db'));
    });
  });

  it('a write from inside the worktree lands in the parent store and creates nothing under <wt>/.cleo', async () => {
    const f = makeFixture();

    const fromWorktree = await getTaskAccessor(f.worktree);
    await fromWorktree.upsertSingleTask({
      id: 'T1',
      title: 'written from the worktree',
      description: 'T12460 regression fixture',
      status: 'pending',
      priority: 'medium',
      createdAt: '2026-09-27T00:00:00Z',
    });

    // Read it back from the worktree AND from the parent.
    expect((await fromWorktree.loadSingleTask('T1'))?.title).toBe('written from the worktree');
    const fromParent = await getTaskAccessor(f.parent);
    expect((await fromParent.loadSingleTask('T1'))?.title).toBe('written from the worktree');

    // Brain (and conduit) share the same chokepoint and the same parent file.
    const brain = await bindBrainDomain(f.worktree);
    expect(brain.store.dbPath).toBe(join(f.parent, '.cleo', 'cleo.db'));

    // The parent store holds the row; the worktree has no store of its own.
    const db = new DatabaseSync(join(f.parent, '.cleo', 'cleo.db'), { readOnly: true });
    try {
      const row = db.prepare("SELECT title FROM tasks_tasks WHERE id = 'T1'").get() as
        | { title: string }
        | undefined;
      expect(row?.title).toBe('written from the worktree');
    } finally {
      db.close();
    }
    expect(dbFilesUnder(join(f.worktree, '.cleo'))).toEqual([]);
  });

  it('writes from inside a CLEO_WORKTREE_ROOT scope land in the parent store', async () => {
    const f = makeFixture();
    await worktreeScope.run({ worktreeRoot: f.worktree, projectHash: 'hash' }, async () => {
      const accessor = await getTaskAccessor();
      await accessor.upsertSingleTask({
        id: 'T2',
        title: 'scoped write',
        description: 'T12460 scope fixture',
        status: 'pending',
        priority: 'medium',
        createdAt: '2026-09-27T00:00:00Z',
      });
    });
    const fromParent = await getTaskAccessor(f.parent);
    expect((await fromParent.loadSingleTask('T2'))?.title).toBe('scoped write');
    expect(dbFilesUnder(join(f.worktree, '.cleo'))).toEqual([]);
  });

  it('the isolation guard checks the path actually opened and refuses a worktree-resident store', async () => {
    const f = makeFixture();
    const wtStore = join(f.worktree, '.cleo', 'cleo.db');
    await expect(openDualScopeDbAtPath('project', wtStore)).rejects.toThrow(
      /E_WT_DB_ISOLATION_VIOLATION/,
    );
    expect(dbFilesUnder(join(f.worktree, '.cleo'))).toEqual([]);
  });

  it('autoRecoverFromBackup never restores into a worktree path', async () => {
    const f = makeFixture();
    const cleoDir = join(f.worktree, '.cleo');
    const stranded = join(cleoDir, 'cleo.db');
    const empty = new DatabaseSync(stranded);
    empty.exec('CREATE TABLE tasks_tasks (id TEXT PRIMARY KEY)');

    // A snapshot with enough rows to look like a valid recovery source.
    const backupDir = join(cleoDir, 'backups', 'sqlite');
    mkdirSync(backupDir, { recursive: true });
    const snapshot = new DatabaseSync(join(backupDir, 'tasks-20260101-000000.db'));
    snapshot.exec('CREATE TABLE tasks_tasks (id TEXT PRIMARY KEY)');
    for (let i = 0; i < 12; i++)
      snapshot.prepare('INSERT INTO tasks_tasks VALUES (?)').run(`T${i}`);
    snapshot.close();

    const sizeBefore = statSync(stranded).size;
    await expect(autoRecoverFromBackup(empty, stranded, f.worktree)).resolves.toBe(false);
    if (empty.isOpen) empty.close();

    const after = new DatabaseSync(stranded, { readOnly: true });
    try {
      expect(
        (after.prepare('SELECT COUNT(*) AS n FROM tasks_tasks').get() as { n: number }).n,
      ).toBe(0);
    } finally {
      after.close();
    }
    expect(statSync(stranded).size).toBe(sizeBefore);
  });
});

describe('T15505 — a late writer never recreates a disposed worktree', () => {
  /** Dispose the worktree while this process still carries its scope. */
  function disposed(): Fixture {
    const f = makeFixture();
    vi.stubEnv('CLEO_WORKTREE_ROOT', f.worktree);
    vi.stubEnv('CLEO_PROJECT_HASH', 'hash');
    rmSync(f.worktree, { recursive: true, force: true });
    git(f.parent, ['worktree', 'prune']);
    return f;
  }

  it('refuses every store open under a stale CLEO_WORKTREE_ROOT and leaves the path free', async () => {
    const f = disposed();
    const opens: Array<() => Promise<unknown>> = [
      () => getTaskAccessor(),
      () => bindBrainDomain(),
      () => openDualScopeDb('project'),
      () => openCleoDb('project'),
      () => openDualScopeDbAtPath('project', join(f.worktree, '.cleo', 'cleo.db')),
    ];
    for (const open of opens) {
      await expect(runWithWorktreeScopeFromEnv(open)).rejects.toMatchObject({
        codeName: 'E_WT_STORE_ROOT_GONE',
      });
      expect(existsSync(f.worktree)).toBe(false);
    }
    // Provisioning the same path again works, and the same scope then reaches the parent store.
    git(f.parent, ['worktree', 'add', f.worktree, 'task/T12460']);
    const handle = await runWithWorktreeScopeFromEnv(() => openDualScopeDb('project'));
    expect(handle.dbPath).toBe(join(f.parent, '.cleo', 'cleo.db'));
  });

  it('refuses the residue of a disposed worktree, seeded identity included', async () => {
    const f = disposed();
    mkdirSync(join(f.worktree, '.cleo'), { recursive: true });
    writeFileSync(
      join(f.worktree, '.cleo', 'project-info.json'),
      JSON.stringify({ projectId: 'proj-t12460', projectHash: 'hash-t12460' }),
    );
    await expect(
      runWithWorktreeScopeFromEnv(() => openDualScopeDb('project')),
    ).rejects.toMatchObject({ codeName: 'E_WT_STORE_ROOT_GONE' });
    expect(readdirSync(join(f.worktree, '.cleo'))).toEqual(['project-info.json']);
  });

  const gate = {
    timestamp: '2026-12-22T00:00:00Z',
    taskId: 'T1',
    gate: 'implemented' as const,
    action: 'set' as const,
    evidence: null,
    agent: 'late',
    sessionId: null,
    passed: true,
    override: false,
  };

  /** Every direct `.cleo/` writer, given the root it captured while the worktree was live. */
  function lateWriters(root: string): Record<string, () => unknown> {
    const decisions = createJsonlDecisionAudit(root);
    return {
      'backup snapshot': () => vacuumIntoBackupAll({ cwd: root, mode: 'required' }),
      'audit prune': () => autoPruneAuditLog(root),
      'contract violation audit': () =>
        appendContractViolation(root, {
          runId: 'r',
          nodeId: 'n',
          field: 'requires',
          key: 'k',
          message: 'm',
          playbookName: 'p',
        }),
      'gate audit': () => appendGateAuditLine(root, gate),
      'force-bypass audit': () =>
        appendForceBypassLine(root, { ...gate, overrideReason: 'r', pid: 1, command: 'c' }),
      'decision audit': () =>
        decisions.write({
          timestamp: gate.timestamp,
          site: 's',
          questionsHash: 'q',
          stateHash: 's',
          answers: {},
          source: 'fallback',
          latencyMs: 1,
        }),
      'worktree audit': () =>
        appendWorktreeAuditEntry(root, {
          actor: 'a',
          action: 'prune',
          target: root,
          success: true,
        }),
      'agent session store': () => openAgentSession({ projectRoot: root }),
      'receipts path': () => getReceiptsAuditPath(root),
      'blob store': () => new CleoBlobStore({ projectRoot: root }).open(),
      'memory bridge': () => writeMemoryBridge(root),
      'context-aware memory bridge': () => generateContextAwareContent(root, 'global'),
      'session-end request': () => requestSessionEndSnapshot(root),
      'session-end worker body': () => snapshotAfterSessionEnd(root),
    };
  }

  /** Run a late writer; a refusal is fine, creating anything is not. */
  async function attempt(write: () => unknown): Promise<void> {
    try {
      await write();
    } catch (err) {
      expect(err).toMatchObject({ codeName: 'E_WT_STORE_ROOT_GONE' });
    }
  }

  it.each([
    'stale CLEO_WORKTREE_ROOT',
    'canonical worktree path',
  ])('no direct .cleo/ writer recreates the path (%s)', async (how) => {
    const f = makeFixture();
    if (how === 'canonical worktree path') vi.stubEnv('CLEO_HOME', join(f.tmp, 'xdg', 'cleo'));
    else vi.stubEnv('CLEO_WORKTREE_ROOT', f.worktree);
    vi.stubEnv('CLEO_SESSION_END_SNAPSHOT', 'detached');
    // The memory bridge writes only in file mode; the config is read before the guard.
    const bridge = await import('../../system/bridge-mode.js');
    const mode = vi.spyOn(bridge, 'resolveBridgeMode').mockResolvedValue('file');
    spawned.armed = true;
    const writers = lateWriters(f.worktree);
    rmSync(f.worktree, { recursive: true, force: true });
    git(f.parent, ['worktree', 'prune']);

    for (const [name, write] of Object.entries(writers)) {
      await attempt(write);
      expect(existsSync(f.worktree), name).toBe(false);
    }
    expect(spawned.calls).toEqual([]);

    // Residue of the disposal (a seeded identity, a log) attracts no write either.
    mkdirSync(join(f.worktree, '.cleo'), { recursive: true });
    writeFileSync(
      join(f.worktree, '.cleo', 'project-info.json'),
      JSON.stringify({ projectId: 'proj-t12460', projectHash: 'hash-t12460' }),
    );
    for (const [name, write] of Object.entries(writers)) {
      await attempt(write);
      expect(readdirSync(join(f.worktree, '.cleo')), name).toEqual(['project-info.json']);
    }
    expect(mergeSweepStoreRoot(f.worktree)).toBeNull();
    mode.mockRestore();
  });

  it('every resolver refuses a retired root and its subdirectories, and accepts it once provisioned again', () => {
    const f = makeFixture();
    vi.stubEnv('CLEO_HOME', join(f.tmp, 'xdg', 'cleo'));
    const sub = join(f.worktree, 'packages', 'x');
    expect(retiredWorktreeRoot(sub)).toBeNull();
    rmSync(f.worktree, { recursive: true, force: true });
    git(f.parent, ['worktree', 'prune']);
    for (const dir of [f.worktree, sub]) {
      expect(retiredWorktreeRoot(dir)).toBe(f.worktree);
      for (const resolveRoot of [
        getProjectRoot,
        getCleoDirAbsolute,
        resolveCleoDir,
        resolveStoreCleoDir,
      ])
        expect(() => resolveRoot(dir)).toThrow(/E_WT_STORE_ROOT_GONE/);
    }
    vi.stubEnv('CLEO_DIR', join(f.worktree, '.cleo'));
    expect(() => resolveCleoDir(f.parent)).toThrow(/E_WT_STORE_ROOT_GONE/);
    vi.stubEnv('CLEO_DIR', undefined);
    git(f.parent, ['worktree', 'add', f.worktree, 'task/T12460']);
    expect(getProjectRoot(f.worktree)).toBe(f.parent);
    expect(resolveCleoDir(f.worktree)).toBe(join(f.parent, '.cleo'));
  });

  it('the session-end worker entry, started before the disposal, creates nothing', async () => {
    const f = disposed();
    const argv = process.argv;
    process.argv = [argv[0] ?? 'node', 'entry', f.worktree, 'token'];
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('worker exit');
    });
    try {
      await expect(import('../../sessions/session-end-snapshot-entry.js')).rejects.toThrow(
        'worker exit',
      );
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      process.argv = argv;
      exit.mockRestore();
    }
    expect(existsSync(f.worktree)).toBe(false);
  });

  it.skipIf(!WORKER_ENTRY_BUILT)(
    'a session ended in a live worktree spawns its worker on the main checkout, without the scope',
    async () => {
      const f = makeFixture();
      await getTaskAccessor(f.parent);
      vi.stubEnv('CLEO_WORKTREE_ROOT', f.worktree);
      vi.stubEnv('CLEO_PROJECT_HASH', 'hash');
      vi.stubEnv('CLEO_SESSION_END_SNAPSHOT', 'detached');
      spawned.armed = true;
      const request = await requestSessionEndSnapshot(f.worktree);
      expect(request.mode).toBe('detached');
      expect(spawned.calls).toHaveLength(1);
      const call = spawned.calls[0];
      expect(call?.args[1]).toBe(f.parent);
      expect(call?.cwd).toBe(f.parent);
      expect(call?.env).not.toHaveProperty('CLEO_WORKTREE_ROOT');
      expect(call?.env).not.toHaveProperty('CLEO_PROJECT_HASH');
      expect(readdirSync(join(f.worktree, '.cleo'))).toEqual(['project-info.json']);
    },
  );

  it('still creates the first store of a new project (cleo init order: .cleo/, then the store)', async () => {
    const f = makeFixture();
    const fresh = join(f.tmp, 'fresh');
    mkdirSync(join(fresh, '.cleo'), { recursive: true });
    const handle = await openDualScopeDb('project', fresh);
    expect(handle.dbPath).toBe(join(fresh, '.cleo', 'cleo.db'));
  });
});

describe('T12460 — scanWorktreeStores (read-only stranded-copy report)', () => {
  it('lists worktree store files and reports whether each holds rows the parent lacks', async () => {
    const f = makeFixture();

    // Parent store with two tasks.
    const accessor = await getTaskAccessor(f.parent);
    for (const id of ['T1', 'T2']) {
      await accessor.upsertSingleTask({
        id,
        title: `parent task ${id}`,
        description: 'T12460 scan fixture',
        status: 'pending',
        priority: 'medium',
        createdAt: '2026-09-27T00:00:00Z',
      });
    }
    resetDbState();
    const parentStore = join(f.parent, '.cleo', 'cleo.db');

    // A stranded copy identical to the parent (nothing newer) ...
    const cleoDir = join(f.worktree, '.cleo');
    copyFileSync(parentStore, join(cleoDir, 'cleo-pre-cleo.db.bak'));
    // ... and a stranded copy holding a row the parent lacks (T999) and a later
    // update to a row the parent has (T1).
    copyFileSync(parentStore, join(cleoDir, 'cleo.db'));
    const copy = new DatabaseSync(join(cleoDir, 'cleo.db'));
    copy.exec("UPDATE tasks_tasks SET updated_at = '2999-01-01T00:00:00Z' WHERE id = 'T1'");
    copy.exec("UPDATE tasks_tasks SET id = 'T999' WHERE id = 'T2'");
    copy.close();

    const before = readdirSync(cleoDir).sort();
    const result = scanWorktreeStores(f.parent, { worktreeBase: f.worktreeBase });

    expect(result.parentStoreExists).toBe(true);
    expect(result.entries).toHaveLength(1);
    const [entry] = result.entries;
    expect(entry?.worktreePath).toBe(f.worktree);
    expect(entry?.registeredWithGit).toBe(true);

    const byName = new Map(entry?.files.map((file) => [file.name, file]));
    expect(byName.get('cleo.db')?.hasRowsNewerThanParent).toBe(true);
    const tasks = byName.get('cleo.db')?.tables.find((t) => t.table === 'tasks_tasks');
    expect(tasks).toMatchObject({ missingInParent: 1, newerThanParent: 1 });
    expect(byName.get('cleo-pre-cleo.db.bak')?.hasRowsNewerThanParent).toBe(false);
    expect(result.filesWithNewerRows).toEqual([join(cleoDir, 'cleo.db')]);

    // Read-only: nothing added, removed, or renamed.
    expect(readdirSync(cleoDir).sort()).toEqual(before);
  });
});
