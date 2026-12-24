/** Recovery across the real CLI and local MCP dispatch after a later worker exits (T15503). */
import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import type { ResumeBoard, Session, Task } from '@cleocode/contracts';
import { allocateScratch, releaseScratch } from '@cleocode/core/paths.js';
import { readLeadStartup } from '@cleocode/core/sessions/lead-startup';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { getBrainAccessor } from '@cleocode/core/store/memory-accessor';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { formatProjectManifest, type ProjectResumeAnchors } from '@cleocode/paths';
import { createGatewayHandler } from '@cleocode/runtime/gateway/dispatch';
import { callTool } from '@cleocode/runtime/gateway/mcp';
import { expect, it, vi } from 'vitest';
import { parseSoleEnvelope } from '../../../cli/__tests__/helpers/envelope.js';
import { SessionHandler } from '../session.js';

async function checkRecovery(kind: 'pr' | 'task' | 'prose' | 'linked') {
  const root = allocateScratch({ owner: 'session.board', purpose: 'cold-lead' });
  const dir = join(root, '.cleo');
  const home = join(root, 'home');
  const cli = (args: string[], sessionId?: string, env: Record<string, string> = {}) => {
    const proc = spawnSync(
      process.execPath,
      [resolve(import.meta.dirname, '../../../../dist/cli/index.js'), ...args],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          CLEO_SESSION_ID: sessionId,
          CLEO_HOME: home,
          CLEO_WARM: '0',
          CLEO_AGENTMBX_DISABLE: '1',
          // The isolated CLI has no Vitest environment. Finish the real
          // snapshot before releasing the project it writes to.
          CLEO_SESSION_END_SNAPSHOT: 'inline',
          CLEO_DISABLE_AUTO_SYNC: '1',
          CLEO_STEWARD_UNIT_DISABLE: '1',
          CLEO_DAEMON_DISABLE: '1',
          ...env,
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
    // Native startup resolves the actual git worktree and its common directory.
    if (kind === 'linked') {
      const git = spawnSync('git', ['init', '--quiet'], { cwd: root, encoding: 'utf8' });
      expect(git.status, git.stderr).toBe(0);
    } else mkdirSync(join(root, '.git'));
    vi.stubEnv('CLEO_ROOT', root);
    vi.stubEnv('CLEO_DIR', dir);
    vi.stubEnv('CLEO_HOME', home);
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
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
    const renderGitHub = (secondHead: string) => {
      const nodes = [
        { number, headRefOid: head },
        { number: 318, headRefOid: secondHead },
      ];
      const repo = {
        id: 'cold-repo',
        p317: { number, state: 'OPEN' },
        pullRequests: { nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false } },
      };
      const link = (headRefOid: string) =>
        JSON.stringify({
          state: 'OPEN',
          mergedAt: null,
          headRefOid,
          statusCheckRollup: [{ name: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' }],
        });
      writeFileSync(
        join(root, 'gh'),
        `#!/bin/sh
case "$1 $2 $3" in
  "pr view 317") echo '${link(head)}' ;;
  "pr view 318") echo '${link(secondHead)}' ;;
  "api graphql "*) echo '${JSON.stringify({ data: { repository: repo } })}' ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o755 },
      );
    };
    if (kind === 'linked') {
      renderGitHub('b'.repeat(40));
      vi.stubEnv('PATH', root + delimiter + process.env.PATH);
    }
    const historicalStop = 'STOP delivery pending a new independent review';
    const updatedAt = new Date().toISOString();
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
        updatedAt,
        notes: note ? [note] : [],
      };
      await (await getTaskAccessor(root)).upsertSingleTask(task);
    };
    await save('T800');
    await save(
      'T802',
      kind === 'linked'
        ? 'Separate release hold'
        : JSON.stringify({ openPRs: kind === 'pr' ? [{ number, head, receiptId }] : [] }),
    );
    await save('T801', kind === 'pr' ? JSON.stringify({ leadHandoff }) : 'Earlier continuation');
    if (kind !== 'pr') await save('T803', 'Independent work');
    await awaitBackgroundOps();
    await closeAllDatabases();

    const expected =
      kind === 'pr'
        ? leadHandoff
        : {
            kind: 'task',
            sourceTaskIds: ['T801', 'T803'],
            taskStatus: 'pending',
            taskUpdatedAt: updatedAt,
            savedNextAction: leadHandoff.savedNextAction,
            blockers: leadHandoff.blockers,
          };
    if (kind !== 'pr') {
      const writer = cli(['session', 'start', '--name', 'Writer', '--agent', 'writer']) as Session;
      if (kind === 'linked') {
        for (const pr of ['318', '317']) cli(['review', 'link', pr, '--task', 'T802'], writer.id);
      }
      cli(
        [
          'update',
          'T801',
          ...(kind === 'linked' ? ['--checkpoint-pr', '317'] : ['--checkpoint-task', 'T803']),
          '--note',
          leadHandoff.savedNextAction,
          ...leadHandoff.blockers.flatMap((hold) => ['--blocker', hold]),
        ],
        writer.id,
      );
      expect(
        cli([
          'session',
          'end',
          '--session',
          writer.id,
          ...(kind === 'linked' ? ['--note', historicalStop] : []),
        ]),
      ).toMatchObject({ ended: true });
    }
    const other = cli(['session', 'start', '--name', 'Unrelated', '--agent', 'other']) as Session;
    expect(other.id).toBeTruthy();
    expect(
      cli(['session', 'end', '--session', other.id, '--note', 'Unrelated work has finished.']),
    ).toMatchObject({
      sessionId: other.id,
      ended: true,
    });
    await (await getBrainAccessor(root)).addObservation({
      id: 'O-resume',
      type: 'lesson',
      title: 'Verify holds before resuming',
      narrative: 'Private incident history',
      sourceType: 'manual',
      createdAt: updatedAt,
    });
    const board = cli(['resume', '--no-mbx', '--no-prs', '--no-git-page']) as ResumeBoard;
    expect(board.projectLesson).toEqual({
      id: 'O-resume',
      rule: 'Verify holds before resuming',
      _next: { fetch: 'cleo memory fetch O-resume' },
    });
    const route = board.summary.projectAnchors.continuation?.latestNote?.lead;
    if (!route) throw Error('Startup omitted the passive lead read');
    const direct = cli([
      ...route.cli.split(' ').slice(1),
      '--no-mbx',
      ...(kind === 'linked' ? ['--prs'] : []),
    ]);
    const gateway = createGatewayHandler({
      handlers: new Map([['session', new SessionHandler()]]),
    });
    // The writer has exited. Both transports must recover the exact same
    // written note, even after the caller loses its session binding.
    if (kind === 'task') {
      const expected = { handoff: { note: 'Unrelated work has finished.' } };
      expect(cli(['session', 'show', other.id, '--include', 'debrief'])).toMatchObject(expected);
      const shown = await callTool(gateway, 'cleo_session_show', {
        sessionId: other.id,
        include: 'debrief',
      });
      expect(JSON.parse(shown.content[0]!.text)).toMatchObject({ success: true, data: expected });
      // The CLI constructs a continuation even with no flags. Closing
      // a resumed session must preserve its write-once handoff.
      cli(['session', 'resume', other.id]);
      expect(cli(['session', 'end', '--session', other.id])).toMatchObject({
        sessionId: other.id,
        ended: true,
      });
      expect(cli(['session', 'show', other.id, '--include', 'debrief'])).toMatchObject(expected);
    }
    const initial = await callTool(gateway, 'cleo_session_board', {
      mbx: false,
      prs: false,
      gitPage: false,
      compact: true,
    });
    expect(JSON.parse(initial.content[0]!.text)).toMatchObject({
      success: true,
      data: { projectLesson: board.projectLesson },
    });
    expect(initial.content[0]!.text).not.toContain('Private incident history');
    const binary = join(root, 'agentmbx');
    const observation = {
      key: projectId,
      state: 'live',
      epoch: 1,
      evidence: null,
      head: {
        agent: 'fixture-lead',
        host: 'fixture',
        kind: 'owner',
        authority: 'owner',
        exp: '2099-01-01T00:00:00.000Z',
      },
      liveness: {
        scope: 'native',
        state: 'active',
        authoritative: true,
        heartbeat_age_s: 1,
        stale_after_s: 600,
        session: { cli: 'claude', session_id: 'lead-session' },
      },
    };
    writeFileSync(
      binary,
      `#!/bin/sh\ntest "$1 $2" = 'lead state' || exit 9\necho '${JSON.stringify(observation)}'\n`,
      { mode: 0o700 },
    );
    // T15646: the lead view is the same on the CLI and MCP, for any session that names it.
    const view = cli(['session', 'board', '--resume', '--no-mbx', '--no-prs']);
    expect(view).toMatchObject({
      savedNextAction: leadHandoff.savedNextAction,
      status: 'checked',
      blockers: leadHandoff.blockers,
      checkpoint: { taskId: 'T801' },
    });
    const viaMcp = await callTool(gateway, 'cleo_session_board', {
      resume: true,
      mbx: false,
      prs: false,
    });
    const sameBytes = JSON.stringify(view);
    expect(JSON.stringify(JSON.parse(viaMcp.content[0]!.text).data)).toBe(sameBytes);
    if (kind === 'linked') {
      const mailbox = { CLEO_AGENTMBX_BIN: binary, CLEO_AGENTMBX_DISABLE: '0' };
      const notice = 'incumbent live: fixture-lead@fixture, read-only, do not take over';
      // Off the lead seat a bare resume prints the same view, read-only.
      expect(
        cli(['resume'], undefined, { ...mailbox, CLAUDE_CODE_SESSION_ID: 'worker-session' }),
      ).toMatchObject({ notice, savedNextAction: leadHandoff.savedNextAction });
      const lead = { ...mailbox, CLAUDE_CODE_SESSION_ID: 'lead-session' };
      const live = JSON.stringify(cli(['resume'], undefined, lead));
      expect(JSON.parse(live)).toMatchObject({
        holds: [{ text: historicalStop }],
        prs: { state: 'live', open: 2 },
        incumbent: { state: 'live', agent: 'fixture-lead' },
      });
      // With live PRs and the lead lookup, the native hook carries the same bytes too.
      for (const [key, value] of Object.entries(lead)) vi.stubEnv(key, value);
      const reply = await callTool(gateway, 'cleo_session_board', { resume: true });
      expect(JSON.stringify(JSON.parse(reply.content[0]!.text).data)).toBe(live);
      expect(JSON.stringify((await readLeadStartup(root))?.resume)).toBe(live);
      vi.stubEnv('CLEO_AGENTMBX_BIN', undefined);
      vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
    }
    const read = async (cursor?: string, compact = false) => {
      const reply = await callTool(gateway, route.mcp, {
        ...route.params,
        ...(kind === 'linked' && { prs: true }),
        mbx: false,
        ...(compact && { compact: true }),
        ...(cursor && { cursor }),
      });
      const envelope = JSON.parse(reply.content[0]!.text);
      expect(Boolean(reply.isError)).toBe(!envelope.success);
      return envelope;
    };
    const first = await read();
    const leadTransfer = { authorized: false, reason: expect.stringContaining('cannot assume') };
    if (kind === 'linked') {
      const recentSessionHolds = [
        { sessionId: expect.any(String), endedAt: expect.any(String), note: historicalStop },
      ];
      expect(first.data.recentSessionHolds).toEqual(recentSessionHolds);
      const page = cli(['session', 'board', '--lead', '--cursor', 'holds.first']);
      expect(page).toMatchObject({ holds: recentSessionHolds, nextCursor: null });
      expect((await read('holds.first')).data).toEqual(page);
      for (const provider of ['claude-code', 'codex']) {
        const hook = spawnSync(
          process.execPath,
          [
            resolve(import.meta.dirname, '../../../../bin/cleo.js'),
            'hook',
            'run',
            '--provider',
            provider,
            '--event',
            'SessionStart',
          ],
          {
            cwd: root,
            env: {
              PATH: process.env.PATH,
              HOME: home,
              CLEO_HOME: home,
              CLEO_AGENT_ROLE: 'lead',
              CLEO_AGENTMBX_BIN: binary,
              CLEO_AGENTMBX_DISABLE: provider === 'codex' ? '0' : '1',
              CLEO_DISABLE_AUTO_SYNC: '1',
              CLEO_DAEMON_DISABLE: '1',
              CLEO_WARM: '0',
            },
            input: JSON.stringify({
              cwd: realpathSync(root),
              hook_event_name: 'SessionStart',
              source: 'startup',
              session_id: 'cold-reader',
            }),
            encoding: 'utf8',
            timeout: 30000,
          },
        );
        expect(hook.status, hook.stderr).toBe(0);
        const context: string = JSON.parse(hook.stdout).hookSpecificOutput.additionalContext;
        const line = context.split('\n').find((row) => row.startsWith('{"transferAuthorized"'));
        expect(JSON.parse(line ?? 'null'), provider + ' ' + context.slice(0, 130)).toMatchObject({
          transferAuthorized: false,
          resume: {
            savedNextAction: leadHandoff.savedNextAction,
            holds: [{ text: historicalStop }],
            ...(provider === 'codex' && {
              notice: 'incumbent live: fixture-lead@fixture, read-only, do not take over',
            }),
          },
        });
      }
      const captured = {
        recentSessionHolds,
        leadTransfer,
        authority: 'evidence-only',
        handoff: {
          success: true,
          data: {
            prNumber: number,
            revisionSha: head,
            blockers: leadHandoff.blockers,
            savedNextAction: leadHandoff.savedNextAction,
          },
        },
        prCheck: { state: 'live', open: 2, savedQueue: 'matches' },
      };
      expect(direct).toMatchObject(captured);
      expect(first).toMatchObject({ success: true, data: captured });
      expect(first.data.roots[1].note).toContain('Separate release hold');
      expect(first.data.leadTransfer.reviewHoldsOn).toContain('T802');
      const compact = await read(undefined, true);
      expect(compact.data).toMatchObject(captured);
      expect(compact.data.roots[0].noteParts.suffix).toContain('headsDigest');
      renderGitHub('c'.repeat(40));
      const changed = {
        leadTransfer,
        handoff: { success: false },
        prCheck: { state: 'live', open: 2, savedQueue: 'differs' },
      };
      expect(cli([...route.cli.split(' ').slice(1), '--no-mbx', '--prs'])).toMatchObject(changed);
      expect(await read()).toMatchObject({ success: true, data: changed });
      return;
    }
    expect(first).toMatchObject({
      success: true,
      data: {
        leadTransfer,
        authority: 'evidence-only',
        handoff: { success: true, data: expected },
      },
    });
    const cursor = first.data.recheckCursor;
    expect(cursor).toMatch(/^lead\./);
    expect(direct).toMatchObject({
      leadTransfer: first.data.leadTransfer,
      authority: 'evidence-only',
      handoff: first.data.handoff,
      recheckCursor: cursor,
    });
    const unchanged = {
      unchanged: true,
      leadTransfer: first.data.leadTransfer,
      authority: 'evidence-only',
    };
    expect(await read(cursor)).toMatchObject({ success: true, data: unchanged });
    const compact = await read(undefined, true);
    expect(compact).toMatchObject({
      success: true,
      data: { leadTransfer, handoff: first.data.handoff, authority: 'evidence-only' },
    });
    const [shared, ...others] = compact.data.roots;
    expect(shared.note).toBeUndefined();
    expect(shared.noteParts.jsonPointer).toBe('/handoff/data');
    const { prefix, suffix } = shared.noteParts;
    expect(prefix + JSON.stringify(compact.data.handoff.data) + suffix).toBe(
      first.data.roots[0].note,
    );
    expect(others).toEqual(first.data.roots.slice(1));
    expect(Buffer.byteLength(JSON.stringify(compact.data))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(first.data)),
    );
    const compactCli = [...route.cli.split(' ').slice(1), '--no-mbx', '--compact'];
    expect(cli(compactCli)).toMatchObject(compact.data);
    const compactCursor = compact.data.recheckCursor;
    expect(compactCursor).toMatch(/^lead\./);
    expect(compactCursor).not.toBe(cursor);
    expect(await read(compactCursor, true)).toMatchObject({ success: true, data: unchanged });
    expect(await read(cursor, true)).toMatchObject({
      success: false,
      error: { code: 'E_CURSOR_STALE', fix: expect.stringContaining('--compact') },
    });
    expect(cli([...route.cli.split(' ').slice(1), '--no-mbx', '--cursor', cursor])).toMatchObject(
      unchanged,
    );
    const hold = 'Pause release until a second reviewer confirms the receipt.';
    if (kind !== 'pr') {
      const editor = cli(['session', 'start', '--name', 'Later', '--agent', 'editor']) as Session;
      if (kind === 'prose') cli(['update', 'T801', '--note', hold], editor.id);
      else cli(['update', 'T803', '--note', 'Target revised.'], editor.id);
      cli(['session', 'end', '--session', editor.id]);
    } else await save('T802', JSON.stringify({ openPRs: [] }));
    expect(await read(cursor)).toMatchObject({
      success: false,
      error: { code: 'E_CURSOR_STALE' },
    });
    const changed = await read();
    expect(await read(compactCursor, true)).toMatchObject({
      success: false,
      error: { code: 'E_CURSOR_STALE' },
    });
    expect((await read(undefined, true)).data).toEqual(changed.data);
    expect(changed).toMatchObject({ success: true, data: { handoff: { success: false } } });
    expect(changed.data.handoff).not.toHaveProperty('data');
    if (kind !== 'pr') {
      expect(changed.data.leadTransfer.authorized).toBe(false);
      if (kind === 'prose') {
        // A later objection invalidates the action. Only the historical evidence survives.
        expect(changed.data.recheckCursor).toBeNull();
        expect(changed.data.handoff.error.message).toContain('Invalidated by newer notes');
        expect(changed.data.roots[0]).toMatchObject({
          id: 'T801',
          note: expect.stringContaining(hold),
          history: {
            historicalCheckpoint: first.data.roots[0].note,
            interveningNotes: [],
            params: { taskId: 'T801', recentNotes: 2, beforeNote: 3 },
          },
        });
      } else {
        expect(changed.data.recheckCursor).toMatch(/^lead\./);
        expect(changed.data.recheckCursor).not.toBe(cursor);
      }
      expect(cli([...route.cli.split(' ').slice(1), '--no-mbx'])).toMatchObject({
        leadTransfer: changed.data.leadTransfer,
        authority: 'evidence-only',
        handoff: changed.data.handoff,
        roots: changed.data.roots,
        recheckCursor: changed.data.recheckCursor,
      });
    }
  } finally {
    await awaitBackgroundOps();
    await closeAllDatabases();
    vi.unstubAllEnvs();
    releaseScratch(root);
  }
}

it.skipIf(process.platform === 'win32')(
  'T15627 T15637 cold CLI, hooks and MCP retain session holds and detect a changed second PR after a linked checkpoint without a queue note',
  () => checkRecovery('linked'),
  90000,
);

it(
  'T15503 discovers the original checkpoint from a cold CLI and rechecks it through MCP',
  () => checkRecovery('pr'),
  90000,
);
it(
  'T15512 rechecks a task checkpoint after the writer and another worker exit',
  () => checkRecovery('task'),
  90000,
);
it(
  'T15571 preserves a newer plain-text hold and refuses the older checkpoint in CLI and MCP',
  () => checkRecovery('prose'),
  90000,
);
