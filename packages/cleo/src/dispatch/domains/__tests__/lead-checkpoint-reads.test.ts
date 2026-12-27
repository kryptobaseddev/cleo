/** The commands a crash checkpoint and a refused session start print, run as printed (T15649). */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Session } from '@cleocode/contracts';
import { writeLeadRecord } from '@cleocode/core/orchestrate/lead-records.js';
import { leadRecordsDir } from '@cleocode/core/orchestrate/lead-records-dir.js';
import { recordWorker } from '@cleocode/core/orchestrate/worker-records.js';
import { allocateScratch, releaseScratch } from '@cleocode/core/paths.js';
import {
  LEAD_CHECKPOINT_KEY,
  type LeadCrashCheckpoint,
} from '@cleocode/core/sessions/lead-checkpoint.js';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { createSession } from '@cleocode/core/store/session-store';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSoleEnvelope } from '../../../cli/__tests__/helpers/envelope.js';

const CLI = resolve(import.meta.dirname, '../../../../dist/cli/index.js');
const DEAD_LEAD = 'ses_20261224000000_dead00';
const DEAD_PID = 999_999_999;
const CLAIMS = 220;

describe('printed lead commands, through the built CLI (T15649)', () => {
  let root: string;

  const run = (args: string[], env: Record<string, string> = {}) => {
    const home = join(root, 'home');
    const proc = spawnSync(process.execPath, [CLI, ...args], {
      cwd: root,
      env: {
        PATH: root + delimiter + process.env.PATH,
        HOME: home,
        CLEO_HOME: home,
        CLEO_WARM: '0',
        CLEO_AGENTMBX_DISABLE: '1',
        CLEO_SESSION_END_SNAPSHOT: 'inline',
        CLEO_DISABLE_AUTO_SYNC: '1',
        CLEO_STEWARD_UNIT_DISABLE: '1',
        CLEO_DAEMON_DISABLE: '1',
        ...env,
      },
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { status: proc.status, envelope: parseSoleEnvelope(proc.stdout) };
  };
  /** Run a printed command, without its leading `cleo`. */
  const runPrinted = (command: string, env?: Record<string, string>) => {
    const [program, ...args] = command.split(' ');
    expect(program).toBe('cleo');
    return run(args, env);
  };
  /** Every row of the store, and every lead record file. */
  const rows = () => {
    const db = new DatabaseSync(join(root, '.cleo', 'cleo.db'), { readOnly: true });
    try {
      // A virtual table needs its extension; its rows are in shadow tables, which are read.
      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name",
        )
        .all()
        .map((row) => String(row['name']));
      const store = Object.fromEntries(
        tables.map((name) => [name, JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())]),
      );
      const dir = leadRecordsDir(root);
      const records = readdirSync(dir).map((name) => name + readFileSync(join(dir, name), 'utf8'));
      return { store, records };
    } finally {
      db.close();
    }
  };

  beforeEach(() => {
    root = allocateScratch({ owner: 'session.board', purpose: 'checkpoint-reads' });
    const dir = join(root, '.cleo');
    for (const path of [dir, join(root, 'home'), join(root, '.git')]) mkdirSync(path);
    vi.stubEnv('CLEO_ROOT', root);
    vi.stubEnv('CLEO_DIR', dir);
    vi.stubEnv('CLEO_HOME', join(root, 'home'));
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    const projectId = 'checkpoint-reads-project';
    writeFileSync(
      join(dir, 'project.json'),
      formatProjectManifest({ schemaVersion: 1, id: projectId, name: 'Reads fixture' }),
    );
    writeFileSync(join(dir, 'project-info.json'), JSON.stringify({ projectId }));
    // No network: every GitHub read fails at once.
    writeFileSync(join(root, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  });
  afterEach(async () => {
    await awaitBackgroundOps();
    await closeAllDatabases();
    vi.unstubAllEnvs();
    await releaseScratch(root);
  });

  it('reads every omitted item without changing a row, also beside a dead lead and worker', async () => {
    const accessor = await getTaskAccessor(root);
    const now = new Date().toISOString();
    for (let i = 0; i < CLAIMS; i++) {
      const id = `T${100 + i}`;
      await accessor.upsertSingleTask({
        id,
        title: `Work ${id}`,
        description: 'Fixture',
        status: 'pending',
        type: i === 0 ? 'epic' : 'task',
        priority: 'medium',
        createdAt: now,
        updatedAt: now,
        notes: ['n'.repeat(200)],
      });
      await accessor.updateTaskFields(id, {
        claimedBySession: i === 0 ? DEAD_LEAD : 'ses_20261224000000_gone00',
        claimedByAgent: 'agent',
        claimedAt: now,
        leaseExpiresAt: '2026-12-24T00:00:00.000Z',
      });
    }
    await createSession(
      {
        id: DEAD_LEAD,
        name: 'dead lead',
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: now,
      },
      root,
    );
    await recordWorker(
      {
        taskId: 'T101',
        instanceId: 'dead-worker',
        agentId: 'agent-dead',
        provider: 'test-provider',
        pid: DEAD_PID,
        pgid: DEAD_PID,
        worktree: root,
        leadMailbox: null,
        sessionId: DEAD_LEAD,
      },
      root,
    );
    mkdirSync(leadRecordsDir(root), { recursive: true });
    writeLeadRecord(root, {
      epicId: 'T100',
      processes: [{ pid: DEAD_PID, startTime: 'gone' }],
      mode: 'interactive',
      cleoSessionId: DEAD_LEAD,
      providerSessionId: 'harness-dead',
      providerCli: 'claude',
      mailbox: null,
      tempDir: null,
      startedAt: now,
    });
    const checkpoint: LeadCrashCheckpoint = {
      version: 1,
      phase: 'active',
      at: now,
      externalAt: null,
      sessionId: DEAD_LEAD,
      agent: null,
      officeEpoch: null,
      taskId: null,
      intent: null,
      tasks: [],
      prs: [],
      workers: [],
      jobs: [],
      mail: [],
      openPrHeads: [],
      omitted: { tasks: CLAIMS, prs: 0, workers: 1, jobs: 0, mail: 0, openPrHeads: 0 },
      warnings: [],
    };
    await accessor.setMetaValue(LEAD_CHECKPOINT_KEY, checkpoint);
    await awaitBackgroundOps();
    await closeAllDatabases();

    const read = run(['session', 'board', '--lead', '--crash-checkpoint']);
    const { expansion } = read.envelope.data as { expansion: Record<string, string> };
    const before = rows();
    const results: Record<string, { items: { id?: string; recordId?: string }[] }> = {};
    for (const [section, command] of Object.entries(expansion)) {
      if (!command.startsWith('cleo ')) continue;
      const { status, envelope } = runPrinted(command);
      expect(status, command).toBe(0);
      results[section] = envelope.data as (typeof results)[string];
      expect(rows(), command).toEqual(before);
    }
    expect(new Set(results['tasks']?.items.map((task) => task.id)).size).toBe(CLAIMS);
    // The holder's own claim is first, as in the checkpoint.
    expect(results['tasks']?.items[0]?.id).toBe('T100');
    expect(results['workers']?.items).toHaveLength(1);

    // The fixture would show a cleanup: the status command settles both.
    expect(run(['orchestrate', 'status']).status).toBe(0);
    expect(rows()).not.toEqual(before);
  }, 300_000);

  it('prints the recovery of a taken agent name, and its commands work', () => {
    // Keep ps from attributing the two simulated conversations to the host test runner's harness.
    const owner = { PATH: root, CLAUDE_CODE_SESSION_ID: 'harness-1' };
    const other = { PATH: root, CLAUDE_CODE_SESSION_ID: 'harness-2' };
    const start = (env: Record<string, string>) =>
      run(['session', 'start', '--agent', 'the-lead'], env);
    const refused = (env: Record<string, string>) => {
      const { status, envelope } = start(env);
      expect(status).not.toBe(0);
      expect(envelope).toMatchObject({ success: false, error: { codeName: 'E_SESSION_CONFLICT' } });
      const fix = envelope.error?.fix ?? '';
      return [...fix.matchAll(/'(?:export CLEO_AGENT_ID=\S+ && )?(cleo session [^']+)'/g)].map(
        ([, command = '']) => command,
      );
    };
    const first = (start(owner).envelope.data as Session).id;
    // Another conversation may neither resume nor end it: it is told only how to work separately.
    const separate = refused(other);
    expect(separate).toEqual([expect.stringMatching(/^cleo session start --agent agent-\w+$/)]);
    expect(runPrinted(separate[0]!, other).status).toBe(0);
    const commands = refused(owner);
    expect(commands).toEqual([
      `cleo session resume ${first}`,
      `cleo session end --session ${first}`,
      'cleo session start --agent the-lead',
    ]);
    for (const command of commands) expect(runPrinted(command, owner).status, command).toBe(0);
  }, 300_000);
});
