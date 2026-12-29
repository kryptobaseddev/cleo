import { describe, expect, it } from 'vitest';
import {
  claim,
  cli,
  leadSwitchesBack,
  line,
  query,
  shell,
  useSharedConversation,
  workerIsIntact,
  write,
} from './helpers/start-race.js';

/**
 * T15876: a worker that starts by name where an automatic session or a crashed lead was, and the
 * way back. Apart from start-race-takeover.test.ts so that neither file sets the length of a run (T16073).
 */
describe('a worker that starts by name after an automatic session or a crashed lead', () => {
  useSharedConversation();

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
