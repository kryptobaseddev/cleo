/** Recovery across the real CLI and local MCP dispatch after a later worker exits (T15503). */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ResumeBoard, Session, Task } from '@cleocode/contracts';
import { allocateScratch, releaseScratch } from '@cleocode/core/paths.js';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { formatProjectManifest, type ProjectResumeAnchors } from '@cleocode/paths';
import { createGatewayHandler } from '@cleocode/runtime/gateway/dispatch';
import { callTool } from '@cleocode/runtime/gateway/mcp';
import { expect, it, vi } from 'vitest';
import { parseSoleEnvelope } from '../../../cli/__tests__/helpers/envelope.js';
import { SessionHandler } from '../session.js';

it('T15503 discovers the original checkpoint from a cold CLI and rechecks it through MCP', async () => {
  const root = allocateScratch({ owner: 'session.board', purpose: 'cold-lead' });
  const dir = join(root, '.cleo');
  const home = join(root, 'home');
  const cli = (args: string[]) => {
    const proc = spawnSync(
      process.execPath,
      [resolve(import.meta.dirname, '../../../../dist/cli/index.js'), ...args],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          CLEO_HOME: home,
          CLEO_WARM: '0',
          CLEO_DISABLE_AUTO_SYNC: '1',
          CLEO_STEWARD_UNIT_DISABLE: '1',
          CLEO_DAEMON_DISABLE: '1',
        },
        encoding: 'utf8',
        timeout: 30000,
      },
    );
    expect(proc.status, proc.error?.message ?? proc.stderr + proc.stdout).toBe(0);
    const result = parseSoleEnvelope(proc.stdout);
    expect(result.success).toBe(true);
    return result.data;
  };
  try {
    mkdirSync(dir);
    mkdirSync(home);
    mkdirSync(join(root, '.git'));
    vi.stubEnv('CLEO_ROOT', root);
    vi.stubEnv('CLEO_DIR', dir);
    vi.stubEnv('CLEO_HOME', home);
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    const projectId = 'cold-recovery-project';
    const resumeAnchors: ProjectResumeAnchors = {
      schemaVersion: 1,
      projectId,
      rootTaskIds: ['T801', 'T802'],
      continuation: { kind: 'task', id: 'T801' },
      source: { kind: 'task', id: 'T800' },
    };
    writeFileSync(
      join(dir, 'project.json'),
      formatProjectManifest({
        schemaVersion: 1,
        id: projectId,
        name: 'Recovery fixture',
        resumeAnchors,
      }),
    );
    writeFileSync(join(dir, 'project-info.json'), JSON.stringify({ projectId }));
    const leadHandoff = {
      sourceTaskIds: ['T801', 'T802'],
      prNumber: 317,
      revisionSha: 'a3'.repeat(20),
      receiptId: 'receipt-317',
      blockers: ['Keep release on hold', 'Check legal review'],
      savedNextAction: 'Preserve both holds.\n' + 'Δ'.repeat(250) + ' Then verify the receipt.',
    };
    const { prNumber: number, revisionSha: head, receiptId } = leadHandoff;
    const save = async (id: string, note?: string) => {
      const task: Task = {
        id,
        title: 'Work ' + id,
        description: 'Fixture',
        status: 'pending',
        type: note ? 'task' : 'epic',
        parentId: note ? 'T800' : null,
        priority: 'medium',
        createdAt: new Date().toISOString(),
        notes: note ? [note] : [],
      };
      await (await getTaskAccessor(root)).upsertSingleTask(task);
    };
    await save('T800');
    await save('T802', JSON.stringify({ openPRs: [{ number, head, receiptId }] }));
    await save('T801', JSON.stringify({ leadHandoff }));
    await awaitBackgroundOps();
    await closeAllDatabases();

    const other = cli(['session', 'start', '--name', 'Unrelated', '--agent', 'other']) as Session;
    expect(other.id).toBeTruthy();
    expect(
      cli(['session', 'end', '--session', other.id, '--note', 'Unrelated work has finished.']),
    ).toMatchObject({
      sessionId: other.id,
      ended: true,
    });
    const board = cli(['resume', '--no-mbx', '--no-prs', '--no-git-page']) as ResumeBoard;
    const route = board.summary.projectAnchors.continuation?.latestNote?.lead;
    if (!route) throw Error('Startup omitted the passive lead read');
    const direct = cli([...route.cli.split(' ').slice(1), '--no-mbx']);
    const gateway = createGatewayHandler({
      handlers: new Map([['session', new SessionHandler()]]),
    });
    const read = async (cursor?: string) => {
      const reply = await callTool(gateway, route.mcp, {
        ...route.params,
        mbx: false,
        ...(cursor && { cursor }),
      });
      const envelope = JSON.parse(reply.content[0]!.text);
      expect(Boolean(reply.isError)).toBe(!envelope.success);
      return envelope;
    };
    const first = await read();
    expect(first).toMatchObject({
      success: true,
      data: { authority: 'evidence-only', handoff: { success: true, data: leadHandoff } },
    });
    const cursor = first.data.recheckCursor;
    expect(cursor).toMatch(/^lead\./);
    expect(direct).toMatchObject({
      authority: 'evidence-only',
      handoff: first.data.handoff,
      recheckCursor: cursor,
    });
    expect(await read(cursor)).toMatchObject({
      success: true,
      data: { unchanged: true, authority: 'evidence-only' },
    });
    await save('T802', JSON.stringify({ openPRs: [] }));
    expect(await read(cursor)).toMatchObject({ success: false, error: { code: 'E_CURSOR_STALE' } });
    const changed = await read();
    expect(changed).toMatchObject({ success: true, data: { handoff: { success: false } } });
    expect(changed.data.handoff).not.toHaveProperty('data');
  } finally {
    await awaitBackgroundOps();
    await closeAllDatabases();
    vi.unstubAllEnvs();
    releaseScratch(root);
  }
}, 90000);
