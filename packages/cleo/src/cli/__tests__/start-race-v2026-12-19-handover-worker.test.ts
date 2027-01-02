import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bindTerminalToSession } from '@cleocode/core/store/session-store';
import { describe, expect, it } from 'vitest';
import {
  conversation,
  insert,
  kept,
  named,
  provider,
  query,
  root,
  seen,
  shell,
  startUnder19,
  until,
  useSharedConversation,
} from './helpers/start-race.js';

/** Apart from start-race-v2026-12-19-handover.test.ts so that no file sets the length of a run (T16073). */
describe('T16276: a named agent that is not the lead, and a helper with a session of its own', () => {
  useSharedConversation();

  it.each([
    ['claude', 'CLAUDE_CODE_SESSION_ID', 'holds its mailbox', {}],
    ['codex', 'CODEX_THREAD_ID', 'holds its mailbox', {}],
    ['claude', 'CLAUDE_CODE_SESSION_ID', 'only inherited its id and name', { seat: 'race-other' }],
    ['codex', 'CODEX_THREAD_ID', 'only inherited its id and name', { seat: 'race-other' }],
    ['codex', 'CODEX_THREAD_ID', 'holds the mailbox of another agent', { mailbox: 'office' }],
    ['codex', 'CODEX_THREAD_ID', 'holds it with a program that is gone', { pid: 99_999_999 }],
    ['codex', 'CODEX_THREAD_ID', 'finds its earlier program running', { live: true }],
    ['codex', 'CODEX_THREAD_ID', 'gets an error from AgentMBX', { answer: 'exit 75' }],
    ['codex', 'CODEX_THREAD_ID', 'has no AgentMBX', { answer: null }],
  ] as Array<
    [
      string,
      string,
      string,
      { seat?: string; mailbox?: string; pid?: number; live?: boolean; answer?: string | null },
    ]
  >)(
    'T16276: a named agent that is not the lead, a %s conversation (%s) that %s',
    async (program, variable, _, options) => {
      const { seat = 'race-second', mailbox = 'lead', pid = process.pid, live, answer } = options;
      const id = await startUnder19();
      const row = {
        ...{ name: mailbox, registered: true, retired: false, state: 'held' },
        holder: { cli: program, session_id: seat, pid },
      };
      const binary = join(root, 'bin/agentmbx');
      // `lead state` fails: this agent has a mailbox, and the project no lead.
      writeFileSync(
        binary,
        `#!/bin/sh\ntest "$1 $2" = 'identity list' || exit 1\n${answer ?? `echo '${JSON.stringify({ identities: [row] })}'`}\n`,
        { mode: 0o755 },
      );
      const caller = {
        ...named,
        CLAUDE_CODE_SESSION_ID: undefined,
        [variable]: 'race-second',
        CLEO_SESSION_ID: id,
        CLEO_AGENTMBX_DISABLE: undefined,
        CLEO_AGENTMBX_BIN: answer === null ? `${binary}-none` : binary,
        MBX_HOME: join(root, 'mbx'),
      };
      const running =
        live &&
        shell(`cleo update T7000 --note first >&2 && touch up; ${until('go')}`, {
          ...named,
          CLEO_SESSION_ID: id,
        });
      const audits = () => query('SELECT action, details_json FROM tasks_audit_log ORDER BY id');
      try {
        if (live) await seen('up');
        const before = [...kept(), audits()];
        const wrote = await shell('cleo update T7000 --note mine', caller, program);
        if (Object.keys(options).length > 0) {
          // A running holder may be named as the duplicate it is.
          expect(
            live ? ['E_SESSION_UNBOUND', 'E_SESSION_AMBIGUOUS'] : ['E_SESSION_UNBOUND'],
            wrote.label,
          ).toContain(wrote.body.error?.codeName);
          expect([...kept(), audits()]).toEqual(before);
          return;
        }
        expect(wrote.code, wrote.label).toBe(0);
        expect(wrote.body.meta.sessionId, wrote.label).toBe(id);
      } finally {
        writeFileSync(join(root, 'go'), '');
        await running;
      }
      const rows = audits().filter((entry) => entry['action'] === 'session_mailbox_resumed');
      expect(rows.map((entry) => JSON.parse(String(entry['details_json'])))).toEqual([
        {
          ...{ mailbox: 'lead', previousConversations: [conversation] },
          conversation: `env:${variable}=race-second`,
        },
      ]);
      const again = await shell(
        'cleo update T7000 --note again',
        { ...caller, CLEO_AGENTMBX_DISABLE: '1' },
        program,
      );
      expect(again.code, again.label).toBe(0);
      expect(again.body.meta.sessionId, again.label).toBe(id);
    },
    180_000,
  );

  it.each([
    ['child', false],
    ['grandchild', true],
  ])(
    'T16276: a helper with its own %s session does not get its crashed lead’s by the inherited id',
    async (_, nested) => {
      const lead = await startUnder19();
      const wrote = await shell('cleo update T7000 --note lead', {
        ...named,
        CLEO_SESSION_ID: lead,
      });
      expect(wrote.code, wrote.label).toBe(0);
      const helper = 'ses_20260101000200_cccccc';
      await insert(helper, 'helper', Date.now() - 60_000);
      const middle = 'ses_20260101000150_dddddd';
      if (nested) await insert(middle, 'middle', Date.now() - 90_000);
      for (const [child, parent] of nested
        ? [
            [middle, lead],
            [helper, middle],
          ]
        : [[helper, lead]])
        query(
          `UPDATE tasks_sessions SET parent_session_id = '${parent}' WHERE id = '${child}' RETURNING id`,
        );
      const own = { ...provider, key: 'env:CLAUDE_CODE_SESSION_ID=race-helper' };
      await bindTerminalToSession(helper, root, [own]);
      const before = kept();
      const refused = await shell('cleo update T7000 --note foreign', {
        CLAUDE_CODE_SESSION_ID: 'race-helper',
        CLEO_SESSION_ID: lead,
      });
      expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
      expect(kept()).toEqual(before);
    },
    180_000,
  );

  it('T16276: a harness without a conversation id does not get a named session by its id, a plain script does', async () => {
    const lead = await startUnder19();
    const nobody = { CLAUDE_CODE_SESSION_ID: undefined, CLEO_SESSION_ID: lead };
    const before = kept();
    const refused = await shell('cleo update T7000 --note foreign', nobody);
    expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
    expect(kept()).toEqual(before);
    const script = await shell('cleo update T7000 --note script', nobody, 'plainsh');
    expect(script.code, script.label).toBe(0);
    expect(script.body.meta.sessionId, script.label).toBe(lead);
  }, 180_000);

  it('T16276: a helper that is the only conversation on record, bound after the start, is not the holder', async () => {
    const lead = await startUnder19();
    query(
      `UPDATE session_terminal_bindings SET bound_at = strftime('%Y-%m-%dT%H:%M:%fZ', bound_at, '+30 seconds') WHERE session_id = '${lead}' RETURNING session_id`,
    );
    const inherited = { ...named, CLEO_SESSION_ID: lead };
    const before = kept();
    const refused = await shell('cleo update T7000 --note foreign', inherited);
    expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
    expect(kept()).toEqual(before);
    const taken = await shell(
      `cleo session resume ${lead} >&2 && cleo update T7000 --note taken`,
      inherited,
    );
    expect(taken.code, taken.label).toBe(0);
    expect(taken.body.meta.sessionId, taken.label).toBe(lead);
  }, 180_000);
});
