import { describe, expect, it } from 'vitest';
import {
  addTask,
  CLI,
  claim,
  cli,
  holder,
  LEAD,
  leadSwitchesBack,
  line,
  notes,
  query,
  run,
  session,
  shell,
  taken,
  useSharedConversation,
  WORKER,
  workerIsIntact,
  write,
} from './helpers/start-race.js';

/**
 * T15876: `session start --agent worker` in the lead's conversation. An older release moved the
 * conversation to the worker without a word; `bindTerminalToSession` alone still writes those rows.
 */
describe('a worker that starts by name only in the lead’s conversation', () => {
  useSharedConversation();

  it('refuses a plain write after an older start took it from a live lead', async () => {
    await taken('bound');
    for (let restart = 0; restart < 2; restart++) {
      const audits = query('SELECT count(*) AS n FROM tasks_audit_log');
      const bindings = query('SELECT * FROM session_terminal_bindings ORDER BY binding_key');
      const refused = await cli(...write);
      expect(refused.code, refused.label).not.toBe(0);
      expect(refused.body.error.codeName, refused.label).toBe('E_SESSION_UNBOUND');
      expect(refused.body.error.message).toContain(`${LEAD} (agent 'lead')`);
      expect(refused.body.error.message).toContain(`${WORKER} (agent 'worker', holds T7001)`);
      expect(notes(), refused.label).not.toContain('plain write');
      expect(query('SELECT count(*) AS n FROM tasks_audit_log')).toEqual(audits);
      expect(query('SELECT * FROM session_terminal_bindings ORDER BY binding_key')).toEqual(
        bindings,
      );
    }
    const end = await cli('session', 'end');
    expect(end.code, end.label).not.toBe(0);
    for (const read of [
      ['session', 'status'],
      ['show', 'T7000'],
    ]) {
      const disputed = await cli(...read);
      expect(disputed.code, disputed.label).toBe(0);
      expect(line(disputed, 'W_SESSION_DISPUTED'), disputed.label).toContain(LEAD);
    }

    const { fix } = (await cli(...write)).body.error;
    const asWorker = /put '(export [^']+)' before/.exec(fix)?.[1];
    const worker = await shell(`${asWorker}; cleo ${write.slice(0, 3).join(' ')} mine`);
    expect(worker.code, worker.label).toBe(0);
    expect(worker.body.meta.sessionId, worker.label).toBe(WORKER);
    await leadSwitchesBack(/run '(cleo session resume [^']+)'/.exec(fix)?.[1] ?? '');
    const still = await shell(`${asWorker}; cleo ${write.slice(0, 3).join(' ')} mine`);
    expect(still.body.meta?.sessionId, still.label).toBe(WORKER);
    workerIsIntact();
  }, 180_000);

  it('names who it acts as when the lead was never bound, in every output mode', async () => {
    await taken('unbound');
    const json = await cli(...write);
    expect(json.code, json.label).toBe(0);
    // Every print offers this caller the same free name.
    const text = line(json, 'W_SESSION_ACTING') ?? '';
    expect(text.replaceAll(/agent-[0-9a-f]{6}/g, 'agent-new'), json.label).toBe(
      `Acting as agent 'worker' in session ${WORKER}. If that is not you, run 'cleo session list --status active' and resume your own session by its id. With no session of your own there, run 'export CLEO_AGENT_ID=agent-new && cleo session start --agent agent-new'. In a harness that starts a new shell for every command, put 'export CLEO_AGENT_ID=agent-new' before every later cleo command.`,
    );
    const quiet = await cli(...write, '--quiet');
    expect(line(quiet, 'W_SESSION_ACTING'), quiet.label).toBe(text);
    expect(quiet.err).toBe('');
    const field = await cli(...write, '--field', '/data/count');
    expect(field.out, field.label).toBe('1\n');
    // Each call here is a new harness process, so the restart notice is on stderr too.
    expect(field.err, field.label).toContain(`warning: ${text}\n`);
    for (const [mode, out] of [
      [['--field', '/data/count'], '1\n'],
      [['--output', 'id'], 'T7000\n'],
      [['--output', 'count'], '1\n'],
    ] as const) {
      const scalar = await cli(...write, ...mode, '--quiet');
      expect(scalar.out, scalar.label).toBe(out);
      expect(scalar.err, scalar.label).toBe(`warning: ${text}\n`);
    }
    const list = await shell('cleo session list --status active --output id');
    expect(list.out, list.label).toContain(LEAD);
    await leadSwitchesBack(`cleo session resume ${LEAD}`);
    workerIsIntact();
  }, 180_000);

  it.each([
    ['no claim', undefined],
    ['an expired claim', -60_000],
    ['a live claim', 600_000],
  ] as const)(
    'treats an automatic session with %s by what it holds',
    async (_label, lease) => {
      await taken('implicit');
      if (lease !== undefined) {
        await claim('T7000', LEAD);
        const until = new Date(Date.now() + lease).toISOString();
        query(
          `UPDATE tasks_tasks SET lease_expires_at = '${until}' WHERE id = 'T7000' RETURNING id`,
        );
      }
      const wrote = await cli(...write);
      if (lease && lease > 0) {
        expect(wrote.body.error?.codeName, wrote.label).toBe('E_SESSION_UNBOUND');
        expect(wrote.body.error.message).toContain(`${LEAD} (started automatically, holds T7000)`);
      } else {
        expect(wrote.code, wrote.label).toBe(0);
        expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain(
          `run 'cleo session resume ${LEAD}'`,
        );
      }
      await leadSwitchesBack(`cleo session resume ${LEAD}`);
      workerIsIntact();
    },
    180_000,
  );

  it('leaves the lead alone when the worker also set CLEO_AGENT_ID', async () => {
    const lead = await cli('session', 'start', '--agent', 'lead');
    const worker = await run([process.execPath, CLI, 'session', 'start', '--agent', 'worker'], {
      CLEO_AGENT_ID: 'worker',
    });
    expect(worker.code, worker.label).toBe(0);
    for (let restart = 0; restart < 2; restart++) {
      const wrote = await cli(...write);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(lead.body.data.id);
      expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain("Acting as agent 'lead'");
    }
  }, 120_000);

  it('never takes the conversation from a live lead, for the first worker or the second', async () => {
    const started = await cli('session', 'start', '--agent', 'lead');
    expect(started.code, started.label).toBe(0);
    const lead = started.body.data.id;
    for (const [name, task] of [
      ['worker', 'T7001'],
      ['second worker', 'T7002'],
    ] as const) {
      if (task === 'T7002') await addTask(task);
      const worker = await cli('session', 'start', '--agent', name);
      expect(worker.code, worker.label).toBe(0);
      expect(line(worker, 'W_SESSION_CONVERSATION'), worker.label).toContain(
        `this conversation stays with ${lead} (agent 'lead')`,
      );
      const claimed = await shell(`${worker.body.data.exportCommand}; cleo claim ${task}`);
      expect(claimed.code, claimed.label).toBe(0);
      expect(holder(task), claimed.label).toBe(worker.body.data.id);
      for (let restart = 0; restart < 2; restart++) {
        const wrote = await cli(...write);
        expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
        expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain("Acting as agent 'lead'");
      }
      expect(session(worker.body.data.id)).toBe('active');
      expect(holder(task)).toBe(worker.body.data.id);
    }
  }, 180_000);

  it.each([
    'no claim',
    'an expired claim',
    'a live claim',
  ] as const)('starts by name after an automatic session with %s', async (state) => {
    const first = await cli(...write);
    const automatic = first.body.meta.sessionId;
    expect(automatic, first.label).toBeTruthy();
    if (state !== 'no claim') {
      const claimed = await cli('claim', 'T7000');
      expect(claimed.code, claimed.label).toBe(0);
    }
    if (state === 'an expired claim')
      query(
        "UPDATE tasks_tasks SET lease_expires_at = '2026-01-01T00:00:00.000Z' WHERE id = 'T7000' RETURNING id",
      );
    const started = await cli('session', 'start', '--agent', 'worker');
    expect(started.code, started.label).toBe(0);
    const worker = started.body.data.id;
    await claim('T7001', worker);
    const said = line(started, 'W_SESSION_CONVERSATION') ?? '';
    expect(said, started.label).toContain(`'cleo session resume ${automatic}'`);
    const wrote = await cli(...write);
    expect(wrote.code, wrote.label).toBe(0);
    if (state === 'a live claim') {
      expect(said).toContain(`${automatic} (started automatically, holds T7000)`);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(automatic);
      const named = /put '(export [^']+)' before/.exec(said)?.[1];
      const asWorker = await shell(`${named}; cleo update T7001 --note mine`);
      expect(asWorker.body.meta?.sessionId, asWorker.label).toBe(worker);
    } else {
      expect(wrote.body.meta.sessionId, wrote.label).toBe(worker);
      expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain(
        `run 'cleo session resume ${automatic}'`,
      );
    }
    await leadSwitchesBack(`cleo session resume ${automatic}`, automatic);
    workerIsIntact(worker);
  }, 180_000);

  it.each([
    ['claude', 'CLAUDE_CODE_SESSION_ID'],
    ['codex', 'CODEX_THREAD_ID'],
    ['kimi', 'KIMI_CODE_SESSION_ID'],
    ['agy', 'ANTIGRAVITY_CONVERSATION_ID'],
  ])(
    'names the crashed lead and lets it take a fresh %s conversation back',
    async (program, id) => {
      const started = await shell('cleo session start --agent lead', {
        CLAUDE_CODE_SESSION_ID: 'race-earlier',
      });
      expect(started.code, started.label).toBe(0);
      const lead = started.body.data.id;
      const caller = { CLAUDE_CODE_SESSION_ID: undefined, [id]: 'race-fresh' };
      const fresh = (text: string) => shell(text, caller, program);
      const worker = (await fresh('cleo session start --agent worker')).body.data.id;
      const claimed = await shell(
        'cleo claim T7001',
        { ...caller, CLEO_SESSION_ID: worker },
        program,
      );
      expect(claimed.code, claimed.label).toBe(0);
      for (let restart = 0; restart < 2; restart++) {
        const wrote = await fresh('cleo update T7000 --note mine');
        expect(wrote.code, wrote.label).toBe(0);
        expect(wrote.body.meta.sessionId, wrote.label).toBe(worker);
        expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain(
          `Acting as agent 'worker' in session ${worker}. If that is not you, run 'cleo session resume ${lead}' to act as ${lead} (agent 'lead')`,
        );
      }
      await leadSwitchesBack(`cleo session resume ${lead}`, lead, fresh);
      workerIsIntact(worker);
      const still = await shell(
        'cleo update T7001 --note mine',
        { ...caller, CLEO_SESSION_ID: worker },
        program,
      );
      expect(still.body.meta?.sessionId, still.label).toBe(worker);
      expect(line(still, 'W_SESSION_ACTING'), still.label).toBeUndefined();
    },
    180_000,
  );
});
