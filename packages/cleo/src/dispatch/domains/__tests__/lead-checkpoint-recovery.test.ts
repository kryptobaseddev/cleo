/** Recovery across the real CLI and local MCP dispatch after a later worker exits (T15503). */
import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import type { ResumeBoard, Session, Task } from '@cleocode/contracts';
import { allocateScratch, releaseScratch } from '@cleocode/core/paths.js';
import { readLeadStartup } from '@cleocode/core/sessions/lead-startup';
import { TERMINAL_KEY_SOURCES } from '@cleocode/core/sessions/terminal-identity.js';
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

async function checkRecovery(kind: 'pr' | 'task' | 'prose' | 'linked' | 'roundtrip' | 'wait') {
  const root = allocateScratch({ owner: 'session.board', purpose: 'cold-lead' });
  const dir = join(root, '.cleo');
  const home = join(root, 'home');
  const cli = (
    args: string[],
    sessionId?: string,
    expectedError?: string,
    env: Record<string, string> = {},
  ) => {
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
    if (expectedError) {
      expect(proc.status).toBe(6);
      expect(parseSoleEnvelope(proc.stdout)).toMatchObject({
        success: false,
        error: { codeName: expectedError },
      });
      return;
    }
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
    // Match the fresh CLI process. A second provider identity correctly denies the simulated lead seat.
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    for (const { kind, envVar } of TERMINAL_KEY_SOURCES)
      if (kind === 'provider') vi.stubEnv(envVar, undefined);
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
    if (kind === 'wait') {
      const native = { CLAUDE_CODE_SESSION_ID: 'lead-session' };
      const session = cli(
        ['session', 'start', '--agent', 'fixture-lead'],
        undefined,
        undefined,
        native,
      ) as Session;
      const sendHook = (sessionId: string, event: string, tool: string, offline: boolean) => {
        const hook = spawnSync(
          process.execPath,
          [
            resolve(import.meta.dirname, '../../../../bin/cleo.js'),
            'hook',
            'ask-enforce',
            '--provider',
            'claude-code',
          ],
          {
            cwd: root,
            encoding: 'utf8',
            timeout: 30000,
            env: {
              CLAUDE_CODE_SESSION_ID: sessionId,
              CLEO_AGENTMBX_BIN: binary,
              PATH: process.env.PATH,
              HOME: home,
              CLEO_HOME: home,
              CLEO_AGENTMBX_DISABLE: offline ? '1' : '0',
              CLEO_DISABLE_AUTO_SYNC: '1',
              CLEO_DAEMON_DISABLE: '1',
              CLEO_STEWARD_UNIT_DISABLE: '1',
              CLEO_WARM: '0',
              CLEO_SESSION_ID: session.id,
            },
            input: JSON.stringify({
              hook_event_name: event,
              tool_name: 'AskUserQuestion',
              session_id: sessionId,
              tool_use_id: tool,
            }),
          },
        );
        expect(hook.status, hook.stderr).toBe(0);
      };
      sendHook('lead-session', 'PreToolUse', 'first-private-id', true);
      const readWait = (...args: string[]) =>
        cli(['session', 'board', '--lead', ...args], undefined, undefined, {
          CLEO_AGENTMBX_BIN: binary,
          CLEO_AGENTMBX_DISABLE: '0',
        });
      const board = readWait();
      expect(board).toMatchObject({
        ownerWait: {
          state: 'unknown',
          reason: 'unverified-start',
          since: expect.any(String),
          provider: 'claude-code',
          sessionId: session.id,
        },
        recheckCursor: null,
        leadTransfer: { authorized: false },
      });
      expect(JSON.stringify(board)).not.toContain('first-private-id');
      sendHook('lead-session', 'PreToolUse', 'same', false);
      const pending = { ownerWait: { state: 'pending', sessionId: session.id, count: 1 } };
      expect(readWait()).toMatchObject(pending);
      expect(readWait('--crash-checkpoint')).toMatchObject(pending);
      expect(readWait('--crash-checkpoint', '--cursor', 'previous')).not.toMatchObject(pending);
      sendHook('nested-session', 'Interrupt', 'same', false);
      sendHook('nested-session', 'PreToolUse', 'same', true);
      sendHook('nested-session', 'PostToolUse', 'same', true);
      expect(readWait()).toMatchObject(pending);
      sendHook('lead-session', 'PostToolUse', 'same', true);
      expect(readWait()).toMatchObject({ ownerWait: { state: 'returned', sessionId: session.id } });
      return;
    }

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

    if (kind === 'roundtrip') {
      const writer = cli(['session', 'start', '--agent', 'writer']) as Session;
      const note = 'STOP until the owner confirms';
      const steps = ['Check the reviewer', 'Recheck the PR head'];
      const holds = ['No deploy', 'No takeover', 'X'.repeat(500)];
      const refs = Array.from({ length: 50 }, (_, i) => 'D' + (11306 + i));
      const later = 'Watcher restarted';
      const handoff = {
        note,
        nextAction: steps[0],
        claimedTaskIdsAtEnd: ['T803'],
        continuation: {
          nextActions: steps,
          blockers: holds,
          refs,
          prHeads: ['#317@abc1234'],
          changedWork: ['Reviewed queue'],
          branches: ['task/T803'],
          worktrees: ['checkout'],
        },
      };
      const notes = [
        'Independent work',
        expect.stringMatching(/ UTC: STOP until the owner confirms$/),
        expect.stringMatching(/ UTC: Watcher restarted$/),
        expect.stringMatching(/ UTC: Review pending$/),
        expect.stringMatching(/ UTC: Hold release$/),
        expect.stringMatching(/ UTC: Check A, B \| C$/),
        expect.stringMatching(/ UTC: Keep both\nlines$/),
      ];
      const readNotes = (count = notes.length) =>
        expect(cli(['show', 'T803', '--full'])).toMatchObject({
          task: { priority: 'high', notes: notes.slice(0, count) },
        });
      const checkClaim = (claimed: boolean) =>
        expect(cli(['claim', 'show', 'T803'])).toMatchObject({ claimed });
      const readEnd = (sessionId = writer.id) => {
        checkClaim(false);
        expect(cli(['session', 'show', sessionId, '--include', 'debrief', '--full'])).toMatchObject(
          { handoff },
        );
        expect(cli(['session', 'handoff', '--full'])).toMatchObject({
          handoff: { ...handoff, sessionId, actionPrStatus: 'unknown' },
        });
        readNotes();
      };
      // Each command and each proof starts in its own process, without a shared JS cache.
      const rows = [
        {
          write: ['note', 'T803', note],
          read: () =>
            expect(cli(['show', 'T803', '--full'])).toMatchObject({
              task: { notes: notes.slice(0, 2) },
            }),
        },
        {
          write: [
            'update',
            'T803',
            '--note',
            later,
            '--notes=Review pending',
            '--note',
            'Hold release',
            '--priority',
            'high',
          ],
          read: () => readNotes(5),
        },
        {
          write: [
            'update',
            'T803',
            '--params',
            JSON.stringify({ notes: ['Check A, B | C', 'Keep both\nlines'] }),
          ],
          read: readNotes,
        },
        {
          write: ['update', 'T803', '--note', '--notes=missing previous value'],
          error: 'E_VALIDATION_FAILED',
          read: readNotes,
        },
        {
          write: ['update', 'T803', '--params', '{"priority":"low","notes":["never append"," "]}'],
          error: 'E_VALIDATION_FAILED',
          read: readNotes,
        },
        {
          write: ['update', 'T803', '--checkpoint-task', 'T802', '--note', 'a', '--notes=b'],
          error: 'E_VALIDATION_FAILED',
          read: readNotes,
        },
        {
          write: ['update', 'T803', '--params', '{"priority":"low"}', '--note', 'c'],
          error: 'E_VALIDATION_FAILED',
          read: readNotes,
        },
        { write: ['claim', 'T803'], read: () => checkClaim(true) },
        {
          write: ['unclaim', 'T803'],
          read: () => {
            checkClaim(false);
            readNotes();
          },
        },
        { write: ['claim', 'T803'], read: () => checkClaim(true) },
        {
          write: [
            'session',
            'end',
            '--next-action',
            'Read',
            '--blocker',
            'X'.repeat(500) + 'A',
            '--blocker',
            'X'.repeat(500) + 'B',
          ],
          error: 'E_VALIDATION',
          read: () => checkClaim(true),
        },
        {
          write: [
            'session',
            'end',
            '--blocker',
            'STOP',
            ...refs.map((ref) => '--ref=' + ref),
            '--ref=T999',
          ],
          error: 'E_VALIDATION',
          read: () => checkClaim(true),
        },
        {
          write: [
            'session',
            'end',
            '--session',
            writer.id,
            '--note',
            note,
            ...steps.flatMap((step) => ['--next-action', step]),
            ...holds.flatMap((hold) => ['--blocker', hold]),
            ...refs.map((ref) => '--ref=' + ref),
            '--pr-head',
            '#317@abc1234',
            '--changed',
            'Reviewed queue',
            '--branch',
            'task/T803',
            '--worktree',
            'checkout',
          ],
          read: readEnd,
        },
      ];
      for (const row of rows) {
        cli(row.write, writer.id, row.error);
        row.read();
      }

      const { id: sessionId } = cli(['session', 'start', '--agent', 'dispatch-writer']) as Session;
      cli(['claim', 'T803'], sessionId);
      vi.stubEnv('CLEO_SESSION_ID', sessionId);
      vi.stubEnv('CLEO_SESSION_END_SNAPSHOT', 'inline');
      vi.stubEnv('CLEO_DISABLE_AUTO_SYNC', '1');
      vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
      const handler = new SessionHandler();
      for (const continuation of [
        { blockers: [...holds, 'X'.repeat(501)], refs },
        { blockers: holds, refs: [...refs, 'T999'] },
      ]) {
        const rejected = await handler.mutate('end', { sessionId, note, continuation });
        expect(rejected).toMatchObject({ success: false, error: { code: 'E_VALIDATION' } });
        expect(cli(['session', 'show', sessionId, '--full'])).toMatchObject({
          id: sessionId,
          status: 'active',
        });
        checkClaim(true);
      }
      const ended = await handler.mutate('end', {
        sessionId,
        note,
        continuation: structuredClone(handoff.continuation),
      });
      expect(ended).toMatchObject({ success: true, data: { sessionId, ended: true } });
      readEnd(sessionId);

      // Exercise orchestrate.handoff with the real session operations, keeping
      // the successor in this non-git fixture.
      const { orchestrateHandoff } = await import('@cleocode/core/orchestrate/handoff-ops');
      const { sessionStatus, sessionEnd, sessionContextInject } = await import(
        '@cleocode/core/session/engine-ops'
      );
      mkdirSync(join(root, 'protocols'), { recursive: true });
      writeFileSync(join(root, 'protocols', 'implementation.md'), '# Implementation protocol\n');
      const predecessor = cli(['session', 'start', '--agent', 'orchestrator']) as Session;
      cli(['update', 'T802', '--files', 'src/review.ts'], predecessor.id);
      cli(['claim', 'T803'], predecessor.id);
      vi.stubEnv('CLEO_SESSION_ID', predecessor.id);
      const instructions = { note: 'Hold release Δ\nAwait review.', nextAction: 'Verify T803' };
      const inputs = {
        taskId: 'T802',
        protocolType: 'implementation',
        noWorktree: true,
        ...instructions,
      };
      const operations = { sessionStatus, sessionEnd, sessionContextInject };
      expect(await orchestrateHandoff(inputs, operations, root)).toMatchObject({
        success: true,
        data: {
          predecessorSessionId: predecessor.id,
          endedSessionId: predecessor.id,
          steps: {
            contextInject: { status: 'completed' },
            sessionEnd: { status: 'completed' },
            spawn: { status: 'completed' },
          },
        },
      });
      expect(cli(['session', 'handoff', '--full'])).toMatchObject({
        handoff: { ...instructions, sessionId: predecessor.id, claimedTaskIdsAtEnd: ['T803'] },
      });
      checkClaim(false);
      readNotes();

      // An actual end followed by resume must not let a replacement overwrite the debrief.
      cli(['session', 'resume', sessionId]);
      cli(['claim', 'T803'], sessionId);
      vi.stubEnv('CLEO_SESSION_ID', sessionId);
      expect(await orchestrateHandoff(inputs, operations, root)).toMatchObject({
        success: false,
        error: { code: 'E_ALREADY_EXISTS', details: { sessionId, ended: false } },
      });
      expect(cli(['session', 'show', sessionId, '--full'])).toMatchObject({ status: 'active' });
      expect(cli(['session', 'show', sessionId, '--include', 'debrief', '--full'])).toMatchObject({
        handoff,
      });
      checkClaim(true);
      readNotes();
      return;
    }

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
    // T15646: the lead view is the same on the CLI and MCP, for any session that names it.
    const view = cli(['session', 'board', '--resume', '--no-mbx', '--no-prs']);
    expect(view).toMatchObject({
      projectLesson: board.projectLesson,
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
    expect(sameBytes).not.toContain('Private incident history');
    expect(JSON.stringify(JSON.parse(viaMcp.content[0]!.text).data)).toBe(sameBytes);
    if (kind === 'linked') {
      const mailbox = { CLEO_AGENTMBX_BIN: binary, CLEO_AGENTMBX_DISABLE: '0' };
      const notice = 'incumbent live: fixture-lead@fixture, read-only, do not take over';
      // Off the lead seat a bare resume prints the same view, read-only.
      expect(
        cli(['resume'], undefined, undefined, {
          ...mailbox,
          CLAUDE_CODE_SESSION_ID: 'worker-session',
        }),
      ).toMatchObject({ notice, savedNextAction: leadHandoff.savedNextAction });
      const lead = { ...mailbox, CLAUDE_CODE_SESSION_ID: 'lead-session' };
      const live = JSON.stringify(cli(['resume'], undefined, undefined, lead));
      expect(JSON.parse(live)).toMatchObject({
        holds: [{ text: historicalStop }],
        prs: { state: 'live', open: 2 },
        incumbent: { state: 'live', agent: 'fixture-lead' },
      });
      // spawnSync gives the CLI only the fixture identity. Give the in-process
      // gateway the same clean harness, even when Vitest runs inside a worker.
      for (const { kind, envVar } of TERMINAL_KEY_SOURCES)
        if (kind === 'provider') vi.stubEnv(envVar, undefined);
      for (const [key, value] of Object.entries(lead)) vi.stubEnv(key, value);
      vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
      const worker = await callTool(gateway, 'cleo_session_board', { resume: true });
      expect(JSON.parse(worker.content[0]!.text).data).toMatchObject({ notice });
      vi.stubEnv('CLEO_AGENT_ROLE', undefined);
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
      // The session-end STOP is a standing directive now (T15642). Every view
      // shows it there once. The dated history read is unchanged.
      const directives = {
        current: [
          {
            id: expect.any(String),
            text: historicalStop,
            source: 'session-end',
            sessionId: expect.any(String),
          },
        ],
      };
      expect(first.data).toMatchObject({ directives });
      expect(first.data).not.toHaveProperty('recentSessionHolds');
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
        directives,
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
      const refresh = first.data.refreshCursor;
      expect(refresh).toMatch(/^refresh\./);
      expect(direct).toMatchObject({ refreshCursor: refresh });
      expect(await read(refresh)).toMatchObject({ success: true, data: { unchanged: true } });
      // Scope mismatch or an invalid tag must not elicit private notes.
      const altered = refresh.slice(0, -1) + (refresh.endsWith('a') ? 'b' : 'a');
      for (const refusal of [
        await read(refresh, true),
        await read(altered),
        await read('refresh.invalid'),
      ]) {
        expect(refusal.success).toBe(false);
        expect(refusal).not.toHaveProperty('data');
        expect(JSON.stringify(refusal)).not.toContain('Separate release hold');
      }
      // A worker changed a child of the second declared root. Neither the PRs nor the checkpoint moved.
      const child: Task = {
        id: 'T804',
        title: 'Assigned follow-up',
        description: 'Fixture',
        parentId: 'T802',
        type: 'subtask',
        status: 'pending',
        priority: 'medium',
        createdAt: updatedAt,
        updatedAt: new Date().toISOString(),
        notes: ['worker report stays on the task'],
      };
      await (await getTaskAccessor(root)).upsertSingleTask(child);
      const reviewChildTasks = { ids: [child.id] };
      const revised = await read(refresh);
      expect(revised).toMatchObject({ success: true, data: { ...captured, reviewChildTasks } });
      expect(revised.data.recheckCursor).toBeTruthy();
      expect(revised.data.recheckCursor).not.toBe(first.data.recheckCursor);
      expect(cli(['session', 'board', '--lead', '--no-mbx', '--prs'])).toEqual(revised.data);
      const resumed = cli(['session', 'board', '--resume', '--no-mbx', '--prs']);
      const mcp = await callTool(gateway, 'cleo_session_board', {
        resume: true,
        mbx: false,
        prs: true,
      });
      expect(JSON.parse(mcp.content[0]!.text)).toEqual(
        expect.objectContaining({ success: true, data: resumed }),
      );
      expect(resumed).toMatchObject({
        reviewChildTasks,
        transferAuthorized: false,
        savedNextAction: leadHandoff.savedNextAction,
      });
      expect(JSON.stringify(resumed)).not.toContain('worker report stays on the task');

      renderGitHub('c'.repeat(40));
      const changed = {
        leadTransfer,
        directives,
        handoff: { success: false },
        prCheck: { state: 'live', open: 2, savedQueue: 'differs' },
      };
      expect(cli([...route.cli.split(' ').slice(1), '--no-mbx', '--prs'])).toMatchObject(changed);
      expect(await read()).toMatchObject({ success: true, data: changed });
      const legacy = await read(first.data.recheckCursor);
      expect(legacy).toMatchObject({ success: false, error: { code: 'E_CURSOR_STALE' } });
      expect(legacy).not.toHaveProperty('data');
      const fresh = await read(refresh);
      expect(fresh).toMatchObject({ success: true, data: changed });
      expect(fresh.data.roots[1].note).toContain('Separate release hold');
      expect(fresh.data).not.toHaveProperty('unchanged');
      expect(Buffer.byteLength(JSON.stringify(fresh.data))).toBeLessThanOrEqual(8192);
      expect(
        cli([...route.cli.split(' ').slice(1), '--no-mbx', '--prs', '--cursor', refresh]),
      ).toMatchObject(changed);
      // Once retired it leaves the board, and the history read still has it.
      const { id } = first.data.directives.current[0];
      const lead = cli(['session', 'start', '--name', 'Lead', '--agent', 'lead']) as Session;
      cli(['session', 'directive', 'retire', id, '--reason', 'Review passed'], lead.id);
      const retired = await read();
      expect(retired).toMatchObject({ success: true, data: { directives: { current: [] } } });
      expect(JSON.stringify(retired.data)).not.toContain(historicalStop);
      expect(cli(['session', 'board', '--lead', '--cursor', 'holds.first'])).toEqual(page);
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
    expect(changed).toMatchObject({
      success: true,
      data: { handoff: { success: kind === 'prose' } },
    });
    if (kind !== 'prose') expect(changed.data.handoff).not.toHaveProperty('data');
    if (kind !== 'pr') {
      expect(changed.data.leadTransfer.authorized).toBe(false);
      if (kind === 'prose') {
        // A plain note never touches the handoff. The hold is shown beside it (T15639).
        expect(changed.data.handoff).toEqual(first.data.handoff);
        expect(changed.data.leadTransfer.reviewHoldsOn).toContain('T801');
        expect(changed.data.roots[0]).toMatchObject({
          id: 'T801',
          note: expect.stringContaining(hold),
          history: {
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
  'T15699 recovers a first native ask during a mailbox fault in a clean CLI without a checkpoint',
  () => checkRecovery('wait'),
  90000,
);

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
  'T15571 T15639 keeps the checkpoint and shows a newer plain-text hold in CLI and MCP',
  () => checkRecovery('prose'),
  90000,
);

it(
  'T15651 checks notes, updates, claim release, session end, continuation and orchestrate.handoff from fresh processes',
  () => checkRecovery('roundtrip'),
  90000,
);
