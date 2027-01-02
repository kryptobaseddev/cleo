import { describe, expect, it } from 'vitest';
import {
  addTask,
  conversation,
  holder,
  query,
  recordHelpers,
  shell,
  useSharedConversation,
} from './helpers/start-race.js';

/** Apart from start-race-v2026-12-19-helpers.test.ts so that neither file sets the length of a run (T16073). */
describe('T16259: an unnamed session that v2026.12.19 stored, used by its exported id', () => {
  useSharedConversation();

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
});
