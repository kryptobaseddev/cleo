import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import {
  bindTerminalToSession,
  isSessionProvenGone,
  sessionsHeldByBindings,
} from '@cleocode/core/store/session-store';
import { describe, expect, it, vi } from 'vitest';
import {
  cli,
  holder,
  insert,
  LEAD,
  line,
  notes,
  printed,
  provider,
  query,
  type Result,
  root,
  shell,
  useSharedConversation,
  WORKER,
  write,
} from './helpers/start-race.js';

/**
 * T15876: `session start --agent worker` in the lead's conversation. An older release moved the
 * conversation to the worker without a word; `bindTerminalToSession` alone still writes those rows.
 */
describe('a worker that starts by name only in the lead’s conversation', () => {
  useSharedConversation();

  it.each([
    ['a write in the same conversation', 'race-worker', 'cleo update T7000 --note restarted'],
    [
      'a resume and a write in a new conversation, with its agent name',
      'race-restarted',
      'cleo session resume $CLEO_SESSION_ID && cleo update T7000 --note restarted',
      'worker',
    ],
    ['a resume in a new conversation', 'race-restarted', 'cleo session resume $CLEO_SESSION_ID'],
    ['a resume without a conversation', undefined, 'cleo session resume $CLEO_SESSION_ID'],
  ])(
    'T15922: records the process of a killed worker that restarted by its session id alone, by %s',
    async (_how, conversationId, act, agent?: string) => {
      const killed = await shell(
        'cleo session start --field /data/id --agent worker > worker.id && read id < worker.id && export CLEO_SESSION_ID=$id && cleo claim T7001 && kill -9 $$',
        { CLAUDE_CODE_SESSION_ID: 'race-worker' },
      );
      expect(killed.code, killed.label).toBe(137);
      const worker = String(holder('T7001'));
      const caller = {
        CLAUDE_CODE_SESSION_ID: conversationId,
        CLEO_SESSION_ID: worker,
        CLEO_AGENT_ID: agent,
      };
      expect(await isSessionProvenGone(worker, root)).toBe(true);
      await insert(LEAD, 'lead', Date.now());
      const accessor = await getTaskAccessor(root);
      /** The lead's take-over after seven quiet minutes. */
      const takeOver = async () => {
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 7 * 60_000 });
        try {
          return await accessor.claimTask('T7001', {
            sessionId: LEAD,
            agentId: null,
            mode: 'take-over',
          });
        } finally {
          vi.useRealTimers();
        }
      };
      const bindings = () => query('SELECT * FROM session_terminal_bindings ORDER BY binding_key');
      const before = bindings();
      const read = await shell('cleo show T7000', caller);
      expect(read.code, read.label).toBe(0);
      expect(bindings()).toEqual(before);
      // T16276: only its own conversation continues by the id alone; anyone else may have inherited it.
      if (conversationId !== 'race-worker') {
        const refused = await shell('cleo update T7000 --note inherited', caller);
        expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
        expect(refused.body.error.fix, refused.label).toContain(`'cleo session resume ${worker}'`);
        expect(notes()).not.toContain('inherited');
        expect(bindings()).toEqual(before);
      }

      // One command in the new process, then a long silent build.
      const restarted = shell(
        `${act}; echo $? > acted; echo $$ > worker.pid; while [ ! -e stop ]; do sleep 0.1; done; cleo update T7000 --note still && kill -9 $$`,
        caller,
      );
      try {
        await vi.waitFor(() => expect(existsSync(join(root, 'worker.pid'))).toBe(true), {
          timeout: 60_000,
          interval: 100,
        });
        if (readFileSync(join(root, 'acted'), 'utf8').trim() !== '0') {
          writeFileSync(join(root, 'stop'), '');
          expect.fail((await restarted).label);
        }
        expect((await sessionsHeldByBindings([worker], root)).get(worker)).toBe('live-harness');
        await expect(takeOver()).rejects.toMatchObject({ code: 35 });
        expect(holder('T7001')).toBe(worker);
        // A second process with the same id is a copy, and never takes the first one's place.
        const copy = await shell('cleo update T7000 --note second', caller);
        expect(copy.body.error?.codeName, copy.label).toBe('E_SESSION_AMBIGUOUS');
        const elsewhere = await shell('cleo update T7000 --note second', {
          ...caller,
          CLAUDE_CODE_SESSION_ID: 'race-copy',
        });
        expect(elsewhere.code, elsewhere.label).not.toBe(0);
        expect(notes()).not.toContain('second');
      } finally {
        writeFileSync(join(root, 'stop'), '');
        const done = await restarted;
        expect(done.code, done.label).toBe(137);
      }
      expect(notes()).toContain('still');
      expect(await isSessionProvenGone(worker, root)).toBe(true);
      // Restarts replace the dead process instead of piling up rows.
      const rows = bindings().length;
      const resume = conversationId ? '' : 'cleo session resume $CLEO_SESSION_ID >&2 && ';
      const again = await shell(`${resume}cleo update T7000 --note again`, caller);
      expect(again.code, again.label).toBe(0);
      expect(bindings()).toHaveLength(rows);
      // With the last process gone too, the lease is free.
      await takeOver();
      expect(holder('T7001')).toBe(LEAD);
    },
    180_000,
  );

  it.each([
    ['the same conversation', 'race-conversation'],
    ['a new conversation', 'race-second'],
  ])(
    'T15922: lets a second live process write in an unnamed session in %s, and records it once the first died',
    async (_where, conversationId) => {
      const at = (name: string) => join(root, name);
      const reached = (name: string) =>
        vi.waitFor(() => expect(existsSync(at(name))).toBe(true), {
          timeout: 60_000,
          interval: 100,
        });
      const pause = (name: string) => `while [ ! -e ${name} ]; do sleep 0.1; done`;
      const recorded = (id: string) =>
        query(`SELECT binding_key AS k FROM session_terminal_bindings WHERE session_id = '${id}'`)
          .map((row) => /^harness:claude:(\d+)@/.exec(String(row['k']))?.[1])
          .filter((pid) => pid !== undefined);
      const first = shell(
        `cleo session start --field /data/id > s.id && cleo update T7000 --note one; echo $$ > first.pid; ${pause('first.end')}`,
      );
      let second: Promise<Result> | undefined;
      try {
        await reached('first.pid');
        const id = readFileSync(at('s.id'), 'utf8').trim();
        const pid = readFileSync(at('first.pid'), 'utf8').trim();
        expect(recorded(id)).toEqual([pid]);
        second = shell(
          `cleo update T7000 --note two; echo $$ > second.pid; ${pause('second.go')}; cleo update T7000 --note three; echo $? > third; ${pause('second.end')}`,
          { CLAUDE_CODE_SESSION_ID: conversationId, CLEO_SESSION_ID: id },
        );
        await reached('second.pid');
        expect(notes()).toContain('two');
        expect(recorded(id)).toEqual([pid]);
        const still = await sessionsHeldByBindings([id], root);
        expect(still.get(id)).toBe('live-harness');

        writeFileSync(at('first.end'), '');
        await first;
        expect(await isSessionProvenGone(id, root)).toBe(true);
        writeFileSync(at('second.go'), '');
        await reached('third');
        expect(notes()).toContain('three');
        expect(recorded(id)).toContain(readFileSync(at('second.pid'), 'utf8').trim());
        expect((await sessionsHeldByBindings([id], root)).get(id)).toBe('live-harness');
      } finally {
        for (const name of ['first.end', 'second.go', 'second.end']) writeFileSync(at(name), '');
        await Promise.all([first, second]);
      }
    },
    180_000,
  );

  it('T15922: lets others write by id in an unnamed session without a process, and changes no record', async () => {
    await insert(WORKER, null, Date.now());
    await bindTerminalToSession(WORKER, root, [provider]);
    const held = `SELECT * FROM session_terminal_bindings WHERE session_id = '${WORKER}'`;
    const before = query(held);
    const wrote = await shell('cleo update T7000 --note byid', {
      CLAUDE_CODE_SESSION_ID: undefined,
      CLEO_SESSION_ID: WORKER,
    });
    expect(query(held), wrote.label).toEqual(before);
    const crossed = await shell('cleo update T7000 --note crossed', {
      CLAUDE_CODE_SESSION_ID: 'race-second',
      CLEO_SESSION_ID: WORKER,
    });
    expect(crossed.code, crossed.label).toBe(0);
    expect(crossed.body.meta.sessionId, crossed.label).toBe(WORKER);
    expect(query(held), crossed.label).toEqual(before);
    const back = await cli('update', 'T7000', '--note', 'holder');
    expect(back.code, back.label).toBe(0);
    expect(back.body.meta.sessionId, back.label).toBe(WORKER);
  }, 120_000);

  it('T15876: never acts as an older session here through an exported id that ended', async () => {
    const other = (await cli('session', 'start', '--agent', 'other')).body.data.id;
    await insert(WORKER, 'worker', Date.now());
    const accessor = await getTaskAccessor(root);
    const [ended] = (await accessor.loadSessions({})).filter((s) => s.id === WORKER);
    await accessor.upsertSingleSession({
      ...ended!,
      status: 'ended',
      endedAt: new Date().toISOString(),
    });
    const env = { CLEO_SESSION_ID: WORKER };
    const refused = await shell('cleo claim T7001', env);
    expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
    expect(holder('T7001')).toBeNull();
    const command = printed(refused.body.error.fix).find((c) => c.includes('session start'));
    const pasted = await shell(`${command} >&2 && cleo claim T7001`, env);
    expect(pasted.code, pasted.label).toBe(0);
    expect(holder('T7001')).not.toBe(other);
    expect(holder('T7001')).not.toBe(WORKER);
  }, 120_000);

  it('names the actor after a start by name only, and stays quiet for a caller that names itself', async () => {
    const started = await cli('session', 'start', '--agent', 'worker');
    expect(started.code, started.label).toBe(0);
    expect(line(started, 'W_SESSION_CONVERSATION'), started.label).toBeUndefined();
    for (let restart = 0; restart < 2; restart++) {
      const wrote = await cli(...write);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(started.body.data.id);
      expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain("agent 'worker'");
    }
    for (const named of [
      { CLEO_SESSION_ID: started.body.data.id },
      { CLEO_SESSION_ID: started.body.data.id, CLEO_AGENT_ID: 'worker' },
    ]) {
      const wrote = await shell('cleo update T7000 --note named', named);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(started.body.data.id);
      expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toBeUndefined();
    }
  }, 120_000);
});
