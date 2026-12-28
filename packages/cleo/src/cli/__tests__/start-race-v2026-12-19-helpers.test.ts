import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { formatProjectManifest } from '@cleocode/paths';
import { describe, expect, it } from 'vitest';
import {
  addTask,
  conversation,
  holder,
  named,
  notes,
  PROJECT,
  query,
  root,
  seen,
  shell,
  startUnder19,
  until,
  useSharedConversation,
} from './helpers/start-race.js';

describe('T16259: a lead that v2026.12.19 stored, beside helpers on record in its session', () => {
  useSharedConversation();

  /** Two helpers that resumed under v2026.12.19: again a conversation each and no process. */
  const recordHelpers = (after = 3_600_000) => {
    for (const helper of ['race-helper', 'race-helper-2'])
      query(
        `INSERT INTO session_terminal_bindings (binding_key, session_id, key_kind, key_source, bound_by_provider, bound_at) SELECT replace(binding_key, 'race-conversation', '${helper}'), session_id, key_kind, key_source, bound_by_provider, '${new Date(Date.now() + after).toISOString()}' FROM session_terminal_bindings WHERE binding_key LIKE '%race-conversation%' RETURNING session_id`,
      );
  };
  const foreign = async (caller: NodeJS.ProcessEnv) => {
    const other = await shell('cleo update T7000 --note foreign', caller);
    expect(other.code, other.label).not.toBe(0);
    return other;
  };
  /** The active lead checkpoint of a session, by the agent `lead`. */
  const saveSeat = async (sessionId: string) => {
    const none = { tasks: [], prs: [], workers: [], jobs: [], mail: [], openPrHeads: [] };
    const omitted = { tasks: 0, prs: 0, workers: 0, jobs: 0, mail: 0, openPrHeads: 0 };
    await (await getTaskAccessor(root)).setMetaValue('lead_checkpoint', {
      ...{ version: 1, phase: 'active', at: new Date().toISOString(), externalAt: null },
      ...{ sessionId, agent: 'lead', officeEpoch: 5, taskId: null, intent: null },
      ...{ ...none, omitted, warnings: [] },
    });
  };
  /** What a refused caller must leave as it was. */
  const kept = () =>
    [
      'SELECT * FROM session_terminal_bindings ORDER BY rowid',
      'SELECT id, status, claimed_by_session, lease_expires_at, notes_json FROM tasks_tasks ORDER BY id',
      'SELECT id, status, ended_at FROM tasks_sessions ORDER BY id',
      "SELECT value FROM tasks_schema_meta WHERE key = 'lead_checkpoint'",
    ].map(query);
  /** Every way to act in the session, by a caller that must not: each is refused and writes nothing. */
  const refusedEverywhere = async (caller: NodeJS.ProcessEnv, id: string) => {
    const before = kept();
    for (const command of [
      'update T7000 --note foreign',
      'claim T7002',
      'update T7001 --checkpoint-task T7003 --note foreign',
      `session end --session ${id}`,
    ]) {
      const other = await shell(`cleo ${command}`, caller);
      expect(other.code, other.label).not.toBe(0);
    }
    for (const refresh of ['', ' --refresh-lead-checkpoint']) {
      const hook = await shell(
        `echo '{"hook_event_name":"Stop","session_id":"x"}' | cleo hook stop --provider claude-code${refresh}`,
        caller,
      );
      expect(hook.label).not.toContain('"sessionId":"' + id);
    }
    expect(kept()).toEqual(before);
  };
  /** The tasks of `work`, with T7001 as the declared continuation, so that it takes a checkpoint. */
  const prepareWork = async () => {
    await addTask('T7002');
    await addTask('T7003');
    writeFileSync(
      join(root, '.cleo', 'project.json'),
      formatProjectManifest({
        schemaVersion: 1,
        id: PROJECT,
        name: 'Start race',
        resumeAnchors: {
          schemaVersion: 1,
          projectId: PROJECT,
          rootTaskIds: ['T7001', 'T7003'],
          continuation: { kind: 'task', id: 'T7001' },
          source: { kind: 'task', id: 'T7003' },
        },
      }),
    );
  };
  /** Update, claim and checkpoint in one program, which stays until \`go\`. */
  const work = `cleo update T7000 --note first >&2 && cleo claim T7002 >&2 && cleo update T7001 --checkpoint-task T7003 --note next >&2 && touch up; ${until('go')}; cleo update T7000 --note second`;

  it.each([
    ['its session id', true],
    ['only its name', false],
  ])(
    'T16259: beside two recorded helpers, keeps working by %s, and nobody else gets in',
    async (_, byId) => {
      const lead = await startUnder19();
      recordHelpers();
      await prepareWork();
      const inherited = { ...named, CLEO_SESSION_ID: lead };
      const stranger = { ...inherited, CLAUDE_CODE_SESSION_ID: 'race-stranger' };
      const { fix } = (await foreign(stranger)).body.error;
      expect(fix).toContain(`${lead} still holds task claims`);
      expect(fix).toContain(`'cleo session resume ${lead}' in `);
      expect(fix).not.toContain('session start');
      // A helper is on record like the lead, but it did not start the session: writing first gains nothing.
      const helper = { ...inherited, CLAUDE_CODE_SESSION_ID: 'race-helper' };
      await refusedEverywhere(helper, lead);
      await refusedEverywhere(stranger, lead);
      const running = shell(work, byId ? inherited : named);
      try {
        await Promise.race([
          seen('up'),
          running.then((early) => Promise.reject(new Error(early.label))),
        ]);
        await foreign(stranger);
        await foreign(inherited);
        await refusedEverywhere(helper, lead);
      } finally {
        writeFileSync(join(root, 'go'), '');
      }
      const wrote = await running;
      expect(wrote.code, wrote.label).toBe(0);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
      expect(holder('T7002')).toBe(lead);
      // The lead's program ended: its helper does not become the lead, its own conversation does.
      await foreign(helper);
      const back = await shell('cleo update T7000 --note back', byId ? inherited : named);
      expect(back.code, back.label).toBe(0);
      expect(back.body.meta.sessionId, back.label).toBe(lead);
      expect(String(notes())).not.toContain('foreign');
    },
    180_000,
  );

  it.each([
    ['with', true],
    ['without', false],
  ])(
    'T16259: a lead that names itself in the conversation of its unnamed session, %s helpers, gets no second session',
    async (_, helpers) => {
      const lead = await startUnder19({});
      if (helpers) recordHelpers();
      query(
        `UPDATE tasks_sessions SET agent_handle = NULL, agent_identifier = NULL WHERE id = '${lead}' RETURNING id`,
      );
      await saveSeat(lead);
      await addTask('T7002');
      const wrote = await shell(
        'cleo update T7000 --note first >&2 && cleo claim T7002 >&2 && cleo update T7000 --note second',
        named,
      );
      expect(wrote.code, wrote.label).toBe(0);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
      expect(holder('T7002')).toBe(lead);
      const again = await shell('cleo update T7000 --note restarted', named);
      expect(again.code, again.label).toBe(0);
      expect(again.body.meta.sessionId, again.label).toBe(lead);
      expect(query('SELECT id FROM tasks_sessions')).toEqual([{ id: lead }]);
      // A helper with its own name still gets its own session.
      const helper = await shell('cleo update T7000 --note helper', { CLEO_AGENT_ID: 'worker' });
      expect(helper.code, helper.label).toBe(0);
      expect(helper.body.meta.sessionId, helper.label).not.toBe(lead);
      expect(holder('T7002')).toBe(lead);
    },
    180_000,
  );

  it.each([
    ['bound again after them', 'UPDATE session_terminal_bindings SET bound_at = $later'],
    ['no longer on record', 'DELETE FROM session_terminal_bindings'],
  ])(
    'T16259: a helper that resumed 30 s after the start is not taken for the lead, whose conversation is %s',
    async (_, change) => {
      const lead = await startUnder19();
      recordHelpers(30_000);
      query(
        `${change.replace('$later', `'${new Date(Date.now() + 7_200_000).toISOString()}'`)} WHERE binding_key LIKE '%race-conversation%' RETURNING session_id`,
      );
      await prepareWork();
      const caller = { ...named, CLEO_SESSION_ID: lead };
      await refusedEverywhere({ ...caller, CLAUDE_CODE_SESSION_ID: 'race-helper' }, lead);
      const { fix } = (await foreign(caller)).body.error;
      expect(fix).toContain(`'cleo session resume ${lead}' in `);
      // Too early, by its name alone, or trying to end it: never told to leave its claims behind.
      for (const [command, env] of [
        [`session resume ${lead}`, caller],
        ['update T7000 --note foreign', named],
        [`session end --session ${lead}`, caller],
      ] as const) {
        const early = await shell(`cleo ${command}`, env);
        expect(early.code, early.label).not.toBe(0);
        expect(early.body.error.fix, early.label).not.toContain('session start');
        if (!command.includes('end')) expect(early.body.error.fix).toContain(' seconds, or reopen');
      }
      const quiet = new Date(Date.now() - 6 * 60_000).toISOString();
      query(
        `UPDATE tasks_sessions SET started_at = '${quiet}', last_activity = '${quiet}' WHERE id = '${lead}' RETURNING id`,
      );
      const back = await shell(
        `cleo session resume ${lead} >&2 && cleo update T7000 --note back`,
        caller,
      );
      expect(back.code, back.label).toBe(0);
      expect(back.body.meta.sessionId, back.label).toBe(lead);
    },
    180_000,
  );

  it.each([
    ['no process and no helper', false, false],
    ['no process and two helpers', false, true],
    ['its process and no helper', true, false],
    ['its process and two helpers', true, true],
  ])(
    'T16259: the exported id of an unnamed session means that session where v2026.12.19 started it, with %s on record',
    async (_, process, helpers) => {
      // The rows of a `cleo session start` by the published v2026.12.19, with no lead checkpoint.
      const [lead, at] = ['ses_20261228211338_7cdbc7', new Date().toISOString()];
      query(
        `INSERT INTO tasks_sessions (id, name, status, scope_json, started_at, last_activity) VALUES ('${lead}', 'session-${lead}', 'active', '{"type":"global"}', '${at}', '${at}') RETURNING id`,
      );
      const rows = [[conversation, 'provider', 'CLAUDE_CODE_SESSION_ID']];
      if (process)
        rows.push([
          `harness:claude:99999999@Mon Dec 28 21:13:35 2026|${conversation}`,
          'harness',
          'process',
        ]);
      for (const [key, kind, source] of rows)
        query(
          `INSERT INTO session_terminal_bindings (binding_key, key_kind, key_source, session_id, bound_by_provider, bound_at) VALUES ('${key}', '${kind}', '${source}', '${lead}', 1, '${at}') RETURNING session_id`,
        );
      if (helpers) recordHelpers();
      await addTask('T7002');
      await addTask('T7003');
      for (const [name, task] of [
        ['lead', 'T7002'],
        ['any-other', 'T7003'],
      ]) {
        const caller = { CLEO_AGENT_ID: name, CLEO_SESSION_ID: lead };
        const wrote = await shell(
          `cleo update T7000 --note first >&2 && cleo claim ${task} >&2 && cleo update T7000 --note second`,
          caller,
        );
        expect(wrote.code, wrote.label).toBe(0);
        expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
      }
      expect([holder('T7002'), holder('T7003')]).toEqual([lead, lead]);
      expect(query('SELECT id FROM tasks_sessions')).toEqual([{ id: lead }]);
    },
    180_000,
  );

  it('T16259: a lead whose session has no name writes under its own, and a caller that inherited both does not', async () => {
    const lead = await startUnder19({});
    recordHelpers();
    query(
      `UPDATE tasks_sessions SET agent_handle = NULL, agent_identifier = NULL WHERE id = '${lead}' RETURNING id`,
    );
    await saveSeat(lead);
    await prepareWork();
    const caller = { ...named, CLEO_SESSION_ID: lead };
    for (const other of ['race-stranger', 'race-helper'])
      await refusedEverywhere({ ...caller, CLAUDE_CODE_SESSION_ID: other }, lead);
    const rows = () => query('SELECT * FROM session_terminal_bindings ORDER BY rowid');
    const before = rows();
    writeFileSync(join(root, 'go'), '');
    const wrote = await shell(work, caller);
    expect(wrote.code, wrote.label).toBe(0);
    expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
    expect(existsSync(join(root, 'up')), wrote.label).toBe(true);
    expect([holder('T7001'), holder('T7002')]).toEqual([lead, lead]);
    // Its own process may be added; nobody's row is taken away.
    expect(rows()).toEqual(expect.arrayContaining(before));
    // Another agent's name is not the lead's, and that agent is told to take its own session.
    const worker = { ...caller, CLEO_AGENT_ID: 'worker', CLAUDE_CODE_SESSION_ID: 'race-helper' };
    expect((await foreign(worker)).body.error.fix).toContain('session start --agent worker');

    // Without its conversation on record nothing proves the lead: the printed way works.
    query(
      "DELETE FROM session_terminal_bindings WHERE binding_key LIKE '%race-conversation%' RETURNING session_id",
    );
    const { fix } = (await foreign(caller)).body.error;
    expect(fix).toContain(`'cleo session resume ${lead}' in `);
    expect(fix).toContain('continue in the conversation that started it');
    expect(fix).not.toContain('env -u');
    expect(fix).not.toContain('session start');
    const quiet = new Date(Date.now() - 6 * 60_000).toISOString();
    query(
      `UPDATE tasks_sessions SET started_at = '${quiet}', last_activity = '${quiet}' WHERE id = '${lead}' RETURNING id`,
    );
    const way = await shell(
      `cleo session resume ${lead} >&2 && cleo update T7000 --note way`,
      caller,
    );
    expect(way.code, way.label).toBe(0);
    expect(way.body.meta.sessionId, way.label).toBe(lead);
    expect(String(notes())).not.toContain('foreign');
  }, 180_000);
});
