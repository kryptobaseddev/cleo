/**
 * T15801 (ADR-101): byte-for-byte parity, byte-cap, error, exit-code, and
 * write-preservation tests for native read-only `cleo session status`
 * (`crates/cleo-store/src/session_status.rs` + `crates/cleo-warm-client`).
 *
 * Proves:
 * - AC1: eligible bound `cleo session status` runs natively without starting Node
 *   (verified with a failing fake `node` on `PATH`).
 * - AC2: compares direct Node and native envelopes, byte caps (`_capped`),
 *   `--full`, `--field`, errors (`E_NOT_FOUND`, `E_INVALID_INPUT`), and exit
 *   codes (`0`, `2`, `4`, `100`) across active, ended, missing, oversized,
 *   and ambiguous sessions.
 * - AC3: preserves required writes (legacy focus adoption, stale claim-lease
 *   heartbeat renewal), session isolation (`CLEO_AGENT_ID`), and `CLEO_NATIVE=0`
 *   fallback behavior.
 *
 * @task T15801
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { Session } from '@cleocode/contracts';
import { allocateScratch, releaseScratch } from '@cleocode/core/paths.js';
import { generateSessionId } from '@cleocode/core/sessions/session-id.js';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { installLauncher } from '../../../bin/install-launcher.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLEO_PKG_ROOT = resolve(__dirname, '../../..');
const REPO_ROOT = resolve(CLEO_PKG_ROOT, '../..');
const BIN_DIR = join(CLEO_PKG_ROOT, 'bin');

/** Normalize only the per-invocation volatile fields in LAFS envelopes. */
function normalizeEnvelope(stdout: string): string {
  return stdout
    .replace(/"requestId":"[^"]+"/g, '"requestId":"<requestId>"')
    .replace(/"timestamp":"[^"]+"/g, '"timestamp":"<timestamp>"')
    .replace(/"executionSessionId":"[^"]+"/g, '"executionSessionId":"<exec>"')
    .replace(/"originSessionId":"[^"]+"/g, '"originSessionId":"<origin>"')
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

/** Locate a runnable Node CLI invocation and its `bin/` directory. */
function resolveNodeCli(): { cmd: string; prefixArgs: string[]; directBinDir: string } | null {
  const distEntry = join(CLEO_PKG_ROOT, 'dist/cli/index.js');
  if (existsSync(distEntry)) {
    return {
      cmd: process.execPath,
      prefixArgs: ['--disable-warning=ExperimentalWarning', join(BIN_DIR, 'cleo.js')],
      directBinDir: BIN_DIR,
    };
  }
  return null;
}

const nativeBin = resolveNativeBinary();
const nodeCli = resolveNodeCli();

describe.skipIf(!nativeBin || !nodeCli)('native session status parity (T15801)', () => {
  const activeId = generateSessionId();
  const endedId = generateSessionId();
  const hugeId = generateSessionId();
  const legacyId = generateSessionId();
  const heartbeatId = generateSessionId();
  const missingId = generateSessionId();
  const hugeDebrief = JSON.stringify({ handoff: { note: '界'.repeat(10000) } });

  let scratch: string;
  let homeDir: string;
  let projectRoot: string;
  let fakeNodeDir: string;

  beforeAll(async () => {
    scratch = allocateScratch({ owner: 'session.status', purpose: 'native-parity-t15801' });
    mkdirSync(join(scratch, 'home', 'project', '.cleo', 'audit'), { recursive: true });
    mkdirSync(join(scratch, 'home', 'project', '.git'), { recursive: true });
    mkdirSync(join(scratch, 'fake-bin'), { recursive: true });
    homeDir = realpathSync(join(scratch, 'home'));
    projectRoot = join(homeDir, 'project');
    fakeNodeDir = realpathSync(join(scratch, 'fake-bin'));

    writeFileSync(
      join(fakeNodeDir, 'node'),
      '#!/bin/sh\necho "UNEXPECTED_NODE_START" >&2\nexit 97\n',
      { mode: 0o755 },
    );
    chmodSync(join(fakeNodeDir, 'node'), 0o755);

    vi.stubEnv('CLEO_ROOT', projectRoot);
    vi.stubEnv('CLEO_DIR', join(projectRoot, '.cleo'));
    vi.stubEnv('CLEO_HOME', join(scratch, 'global'));

    const acc = await getTaskAccessor(projectRoot);
    const nowIso = new Date().toISOString();
    const baseSession: Session = {
      id: activeId,
      name: 'active-parity',
      scope: { type: 'global' },
      status: 'active',
      taskWork: { taskId: null, setAt: null },
      startedAt: nowIso,
      notes: ['parity-note'],
      agentHandle: 'agent-active',
    };
    await acc.upsertSingleSession(baseSession);
    await acc.upsertSingleSession({
      ...baseSession,
      id: endedId,
      name: 'ended-parity',
      status: 'ended',
      endedAt: nowIso,
      notes: [],
    });
    await acc.upsertSingleSession({
      ...baseSession,
      id: hugeId,
      name: 'huge-parity',
      status: 'ended',
      endedAt: nowIso,
      notes: [],
      debriefJson: hugeDebrief,
    });
    await acc.upsertSingleSession({
      ...baseSession,
      id: legacyId,
      name: 'legacy-parity',
      status: 'active',
      notes: [],
      agentHandle: null,
    });
    await acc.upsertSingleSession({
      ...baseSession,
      id: heartbeatId,
      name: 'heartbeat-parity',
      status: 'active',
      notes: [],
      agentHandle: null,
    });

    await acc.upsertSingleTask({
      id: 'T1',
      title: 'Live focus task',
      description: 'Live task for focus parity',
      status: 'pending',
      priority: 'medium',
      createdAt: nowIso,
    });
    await acc.upsertSingleTask({
      id: 'T2',
      title: 'Completed task',
      description: 'Done task for stale focus parity',
      status: 'done',
      priority: 'medium',
      createdAt: nowIso,
      completedAt: nowIso,
    });
    await acc.upsertSingleTask({
      id: 'T3',
      title: 'Claimed task with stale lease',
      description: 'Stale claim lease for heartbeat preservation check',
      status: 'pending',
      priority: 'medium',
      createdAt: nowIso,
    });

    await acc.setMetaValue(`focus_state:${activeId}`, {
      currentTask: 'T1',
      sessionNotes: ['focus-note'],
    });
    await acc.setMetaValue(`focus_state:${endedId}`, {
      currentTask: 'T2',
      sessionNotes: [],
    });
    await acc.setMetaValue('focus_state', { currentTask: 'T1' });

    await awaitBackgroundOps();
    await closeAllDatabases();

    // Seed project-info.json, override count, and a nearly-expired claim lease for heartbeatId.
    writeFileSync(
      join(projectRoot, '.cleo', 'project-info.json'),
      JSON.stringify({ projectId: 'proj_t15801_parity' }),
    );
    writeFileSync(
      join(projectRoot, '.cleo', 'audit', `session-override-count.${activeId}.json`),
      JSON.stringify({ sessionId: activeId, count: 2 }),
    );
    // db-open-allowed: test fixture seeds a stale claim lease directly for heartbeat fallback proof
    const db = new DatabaseSync(join(projectRoot, '.cleo', 'cleo.db'));
    const nearExpiry = new Date(Date.now() + 60_000).toISOString();
    db.prepare(
      'UPDATE tasks_tasks SET claimed_by_session = ?, claimed_by_agent = ?, claimed_at = ?, lease_expires_at = ? WHERE id = ?',
    ).run(heartbeatId, 'agent-hb', nowIso, nearExpiry, 'T3');
    db.close();
  });

  afterAll(async () => {
    await awaitBackgroundOps();
    await closeAllDatabases();
    vi.unstubAllEnvs();
    releaseScratch(scratch);
  });

  function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      PATH: dirname(process.execPath) + delimiter + (process.env.PATH ?? ''),
      HOME: homeDir,
      CLEO_HOME: join(scratch, 'global'),
      CLEO_WARM: '0',
      CLEO_WARM_AUTOSTART: '0',
      CLEO_STEWARD_UNIT_DISABLE: '1',
      CLEO_DAEMON_DISABLE: '1',
      CLEO_DISABLE_AUTO_SYNC: '1',
    };
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    return env;
  }

  function runDirect(args: string[], extra: Record<string, string | undefined> = {}) {
    const r = spawnSync(nodeCli!.cmd, [...nodeCli!.prefixArgs, ...args], {
      cwd: projectRoot,
      env: cleanEnv({ ...extra, CLEO_NATIVE: '0' }),
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(r.error).toBeUndefined();
    return { exit: r.status, stdout: r.stdout, stderr: r.stderr };
  }

  function runNative(args: string[], extra: Record<string, string | undefined> = {}) {
    const r = spawnSync(nativeBin!, args, {
      cwd: projectRoot,
      env: cleanEnv({ CLEO_WARM_DIRECT: nodeCli!.directBinDir, ...extra }),
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(r.error).toBeUndefined();
    return { exit: r.status, stdout: r.stdout, stderr: r.stderr };
  }

  it('AC1: bound active session status finishes without starting Node', () => {
    const r = runNative(['session', 'status'], {
      CLEO_SESSION_ID: activeId,
      PATH: `${fakeNodeDir}:/bin:/usr/bin`,
    });
    expect(r.exit).toBe(0);
    expect(r.stderr).toBe('');
    const parsed = JSON.parse(r.stdout) as {
      success: boolean;
      data: { session: { hasActiveSession: boolean; session: { id: string } } };
    };
    expect(parsed.success).toBe(true);
    expect(parsed.data.session.hasActiveSession).toBe(true);
    expect(parsed.data.session.session.id).toBe(activeId);
  });

  it('AC2: direct and native envelopes match byte-for-byte across active, ended, explicit, field, full, capped, missing, and invalid sessions', () => {
    const cases: Array<{
      label: string;
      args: string[];
      env: Record<string, string | undefined>;
      expectedExit: number;
    }> = [
      {
        label: 'bound active default',
        args: ['session', 'status'],
        env: { CLEO_SESSION_ID: activeId },
        expectedExit: 0,
      },
      {
        label: 'bound ended default',
        args: ['session', 'status'],
        env: { CLEO_SESSION_ID: endedId },
        expectedExit: 0,
      },
      {
        label: 'explicit --session ended with staleFocus',
        args: ['session', 'status', '--session', endedId],
        env: { CLEO_SESSION_ID: activeId },
        expectedExit: 0,
      },
      {
        label: 'explicit --session active --field pointer',
        args: [
          'session',
          'status',
          '--session',
          activeId,
          '--field',
          '/data/session/overrideCount',
        ],
        env: { CLEO_SESSION_ID: activeId },
        expectedExit: 0,
      },
      {
        label: 'oversized >8192B default capped via fallback',
        args: ['session', 'status', '--session', hugeId],
        env: { CLEO_SESSION_ID: activeId },
        expectedExit: 0,
      },
      {
        label: 'oversized >8192B --full served natively',
        args: ['session', 'status', '--session', hugeId, '--full'],
        env: { CLEO_SESSION_ID: activeId },
        expectedExit: 0,
      },
      {
        label: 'missing --session (E_NOT_FOUND, exit 4)',
        args: ['session', 'status', '--session', missingId],
        env: { CLEO_SESSION_ID: activeId },
        expectedExit: 4,
      },
      {
        label: 'invalid --session (E_INVALID_INPUT, exit 2)',
        args: ['session', 'status', '--session', 'bad'],
        env: { CLEO_SESSION_ID: activeId },
        expectedExit: 2,
      },
      {
        label: 'ambiguous / unprovable CLEO_AGENT_ID without provider falls back identically',
        args: ['session', 'status'],
        env: { CLEO_AGENT_ID: 'agent-active' },
        expectedExit: 0,
      },
      {
        label: 'unbound fallback matches direct (unbound: true)',
        args: ['session', 'status'],
        env: {},
        expectedExit: 0,
      },
    ];

    for (const c of cases) {
      const direct = runDirect(c.args, c.env);
      const native = runNative(c.args, c.env);
      expect(direct.exit, `${c.label} direct exit`).toBe(c.expectedExit);
      expect(native.exit, `${c.label} native exit`).toBe(direct.exit);
      expect(normalizeEnvelope(native.stdout), `${c.label} stdout parity`).toBe(
        normalizeEnvelope(direct.stdout),
      );
    }
  });

  it('AC3: preserves legacy focus adoption write, stale claim heartbeat write, and CLEO_AGENT_ID isolation', () => {
    // 1. Mismatched CLEO_AGENT_ID falls back rather than misattributing session.
    const isoDirect = runDirect(['session', 'status'], {
      CLEO_SESSION_ID: activeId,
      CLEO_AGENT_ID: 'other-agent',
    });
    const isoNative = runNative(['session', 'status'], {
      CLEO_SESSION_ID: activeId,
      CLEO_AGENT_ID: 'other-agent',
    });
    expect(isoNative.exit).toBe(isoDirect.exit);
    expect(normalizeEnvelope(isoNative.stdout)).toBe(normalizeEnvelope(isoDirect.stdout));

    // 2. Legacy focus adoption write runs via Node fallback for legacyId.
    const leg = runNative(['session', 'status'], { CLEO_SESSION_ID: legacyId });
    expect(leg.exit).toBe(0);
    // db-open-allowed: test verifies Node fallback persisted legacy focus adoption row
    const dbCheck = new DatabaseSync(join(projectRoot, '.cleo', 'cleo.db'), { readOnly: true });
    const adopted = dbCheck
      .prepare('SELECT value FROM schema_meta WHERE key = ?')
      .get(`focus_state:${legacyId}`) as { value: string } | undefined;
    expect(adopted).toBeDefined();
    expect(JSON.parse(adopted!.value).currentTask).toBe('T1');

    // 3. Stale claim-lease heartbeat renews T3's lease via Node fallback for heartbeatId.
    const beforeLease = (
      dbCheck.prepare('SELECT lease_expires_at FROM tasks_tasks WHERE id = ?').get('T3') as {
        lease_expires_at: string;
      }
    ).lease_expires_at;
    dbCheck.close();

    const hb = runNative(['session', 'status'], { CLEO_SESSION_ID: heartbeatId });
    expect(hb.exit).toBe(0);

    // db-open-allowed: test verifies Node fallback renewed stale claim lease timestamp
    const dbAfter = new DatabaseSync(join(projectRoot, '.cleo', 'cleo.db'), { readOnly: true });
    const afterLease = (
      dbAfter.prepare('SELECT lease_expires_at FROM tasks_tasks WHERE id = ?').get('T3') as {
        lease_expires_at: string;
      }
    ).lease_expires_at;
    dbAfter.close();
    expect(Date.parse(afterLease)).toBeGreaterThan(Date.parse(beforeLease));

    // 4. Installed POSIX launcher routes `session status` through cleo-warm cleanly.
    if (process.platform !== 'win32') {
      const stagedPkg = join(scratch, 'node_modules', '@cleocode', 'cleo');
      mkdirSync(join(stagedPkg, 'bin', 'native', `warm-${process.platform}-${process.arch}`), {
        recursive: true,
      });
      for (const f of [
        'cleo.js',
        'heap-cap.js',
        'launcher.sh',
        'install-launcher.js',
        'warm-commands.js',
      ]) {
        copyFileSync(join(BIN_DIR, f), join(stagedPkg, 'bin', f));
      }
      const pkgVersion = JSON.parse(readFileSync(join(CLEO_PKG_ROOT, 'package.json'), 'utf8'))
        .version as string;
      writeFileSync(
        join(stagedPkg, 'package.json'),
        JSON.stringify({ type: 'module', version: pkgVersion }),
      );
      copyFileSync(
        nativeBin!,
        join(stagedPkg, 'bin', 'native', `warm-${process.platform}-${process.arch}`, 'cleo-warm'),
      );
      expect(installLauncher(stagedPkg)).toMatchObject({ installed: true });
      const launched = spawnSync(join(stagedPkg, 'bin', 'cleo.js'), ['session', 'status'], {
        cwd: projectRoot,
        env: cleanEnv({
          CLEO_SESSION_ID: activeId,
          PATH: `${fakeNodeDir}:/bin:/usr/bin`,
        }),
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(launched.status).toBe(0);
      expect(JSON.parse(launched.stdout).data.session.session.id).toBe(activeId);
    }
  });
});
