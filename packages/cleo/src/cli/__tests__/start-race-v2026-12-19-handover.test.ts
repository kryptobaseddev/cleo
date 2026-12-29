import { describe, expect, it } from 'vitest';
import {
  conversation,
  kept,
  named,
  prepareWork,
  query,
  shell,
  startUnder19,
  useSharedConversation,
} from './helpers/start-race.js';

describe('T16276: a named session whose program is gone needs an explicit handover', () => {
  useSharedConversation();

  it.each([
    ['claude', 'CLAUDE_CODE_SESSION_ID', 'its conversation'],
    ['codex', 'CODEX_THREAD_ID', 'its conversation'],
    ['kimi', 'KIMI_CODE_SESSION_ID', 'its conversation'],
    ['agy', 'ANTIGRAVITY_CONVERSATION_ID', 'its conversation'],
    ['gemini', 'GEMINI_SESSION_ID', 'its conversation'],
    ['cursor-agent', 'CURSOR_CONVERSATION_ID', 'its conversation'],
    ['opencode', 'OPENCODE_SESSION_ID', 'its conversation'],
    ['claude', 'CLAUDE_CODE_SESSION_ID', 'no conversation'],
    ['codex', 'CODEX_THREAD_ID', 'no conversation'],
    ['kimi', 'KIMI_CODE_SESSION_ID', 'no conversation'],
    ['agy', 'ANTIGRAVITY_CONVERSATION_ID', 'no conversation'],
    ['gemini', 'GEMINI_SESSION_ID', 'no conversation'],
    ['cursor-agent', 'CURSOR_CONVERSATION_ID', 'no conversation'],
    ['opencode', 'OPENCODE_SESSION_ID', 'no conversation'],
  ])(
    'T16276: after its program ended, an unseen %s conversation (%s) with the inherited id and name needs a resume, with %s on record',
    async (program, variable, record) => {
      const lead = await startUnder19();
      await prepareWork();
      const wrote = await shell('cleo update T7000 --note lead', {
        ...named,
        CLEO_SESSION_ID: lead,
      });
      expect(wrote.code, wrote.label).toBe(0);
      if (record === 'no conversation')
        query(
          `UPDATE session_terminal_bindings SET binding_key = substr(binding_key, 1, instr(replace(binding_key, '#', '|'), '|') - 1) || '|session:${lead}' WHERE key_kind = 'harness' RETURNING session_id`,
        );
      if (record === 'no conversation')
        query(
          "DELETE FROM session_terminal_bindings WHERE key_kind <> 'harness' RETURNING session_id",
        );
      const left = query('SELECT binding_key AS k FROM session_terminal_bindings').map((row) =>
        String(row['k']),
      );
      expect(left.some((key) => /^harness:claude:\d+@/.test(key))).toBe(true);
      expect(left.some((key) => key.includes(conversation))).toBe(record === 'its conversation');
      const helper = {
        ...named,
        CLAUDE_CODE_SESSION_ID: undefined,
        [variable]: 'race-unseen',
        CLEO_SESSION_ID: lead,
      };
      const before = kept();
      for (const command of ['update T7000 --note foreign', 'claim T7002', 'session end']) {
        const refused = await shell(`cleo ${command}`, helper, program);
        expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
        expect(refused.body.error.fix, refused.label).toContain(`'cleo session resume ${lead}'`);
      }
      expect(kept()).toEqual(before);
      const taken = await shell(
        `cleo session resume ${lead} >&2 && cleo update T7000 --note taken`,
        helper,
        program,
      );
      expect(taken.code, taken.label).toBe(0);
      expect(taken.body.meta.sessionId, taken.label).toBe(lead);
    },
    180_000,
  );
});
