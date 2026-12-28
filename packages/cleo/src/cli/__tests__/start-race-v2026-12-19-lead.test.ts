import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  conversation,
  holder,
  query,
  root,
  shell,
  useSharedConversation,
} from './helpers/start-race.js';

describe('T16097: a lead that v2026.12.19 stored with its conversation and name only', () => {
  useSharedConversation();

  const named = { CLEO_AGENT_ID: 'lead' };
  const second = { ...named, CLAUDE_CODE_SESSION_ID: 'race-second' };
  const until = (name: string) => `while [ ! -e ${name} ]; do sleep 0.1; done`;
  const seen = (name: string) =>
    vi.waitFor(() => expect(existsSync(join(root, name))).toBe(true), 60_000);

  /** v2026.12.19 kept the agent row with `CLEO_AGENT_ID` set, else the conversation's own. */
  async function startUnder19(caller: NodeJS.ProcessEnv = named) {
    const agent = caller === named;
    const started = await shell('cleo session start --agent lead >&2 && cleo claim T7001', caller);
    expect(started.code, started.label).toBe(0);
    query(
      `DELETE FROM session_terminal_bindings WHERE key_kind <> '${agent ? 'agent' : 'provider'}' RETURNING session_id`,
    );
    expect(query('SELECT binding_key AS k FROM session_terminal_bindings')).toEqual([
      { k: agent ? `${conversation}|agent:lead` : conversation },
    ]);
    return String(holder('T7001'));
  }

  it.each([
    ['CLEO_AGENT_ID', named, named],
    ['only --agent', {}, {}],
    ['only --agent, then CLEO_AGENT_ID', {}, named],
  ])(
    'started with %s, returns after a crash once it wrote by its id, and is protected while it runs',
    async (_, caller, writer) => {
      const lead = await startUnder19(caller);
      const running = shell(
        `cleo update T7001 --note upgraded >&2 && echo $$ > pid && touch up; ${until('go')}; cleo update T7001 --note still`,
        { ...writer, CLEO_SESSION_ID: lead },
      );
      try {
        await seen('up');
        const refused = await shell(`cleo session resume ${lead}`, second);
        expect(refused.code, refused.label).not.toBe(0);
        const pid = readFileSync(join(root, 'pid'), 'utf8').trim();
        expect(refused.body.error.message, refused.label).toContain(`(pid ${pid})`);
      } finally {
        writeFileSync(join(root, 'go'), '');
      }
      const wrote = await running;
      expect(wrote.code, wrote.label).toBe(0);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
      const back = await shell(
        `cleo session resume ${lead} >&2 && cleo update T7001 --note back`,
        second,
      );
      expect(back.code, back.label).toBe(0);
      expect(back.body.meta.sessionId, back.label).toBe(lead);
    },
    180_000,
  );

  it.each([
    ['CLEO_AGENT_ID', named],
    ['only --agent', {}],
  ])(
    'started with %s, returns after 5 quiet minutes without a process on record, and its earlier copy is refused',
    async (_, caller) => {
      const lead = await startUnder19(caller);
      const early = await shell(`cleo session resume ${lead}`, second);
      expect(early.code, early.label).not.toBe(0);
      expect(early.body.error.fix, early.label).toMatch(
        new RegExp(
          `'cleo session resume ${lead}' in \\d+ seconds, or reopen the same conversation`,
        ),
      );
      const quiet = new Date(Date.now() - 6 * 60_000).toISOString();
      query(
        `UPDATE tasks_sessions SET started_at = '${quiet}', last_activity = '${quiet}' WHERE id = '${lead}' RETURNING id`,
      );
      const other = await shell(`cleo session resume ${lead}`, {
        ...second,
        CLEO_AGENT_ID: 'worker',
      });
      expect(other.code, other.label).not.toBe(0);
      const copy = shell(`${until('go')}; cleo update T7001 --note copy`, {
        ...caller,
        CLEO_SESSION_ID: lead,
      });
      const back = shell(
        `cleo session resume ${lead} > resumed.json; touch go; ${until('done')}; cleo update T7001 --note back`,
        second,
      );
      try {
        const refused = await copy;
        expect(refused.code, refused.label).not.toBe(0);
      } finally {
        writeFileSync(join(root, 'done'), '');
      }
      const wrote = await back;
      expect(wrote.code, wrote.label).toBe(0);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
      const resumed = JSON.parse(readFileSync(join(root, 'resumed.json'), 'utf8'));
      expect(JSON.stringify(resumed.meta.warnings)).toContain('had no process on record');
    },
    180_000,
  );
});
