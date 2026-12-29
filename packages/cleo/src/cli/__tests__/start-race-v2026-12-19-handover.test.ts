import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readProcessEntry } from '@cleocode/core/sessions/terminal-identity';
import { bindTerminalToSession } from '@cleocode/core/store/session-store';
import { describe, expect, it } from 'vitest';
import {
  conversation,
  holder,
  insert,
  kept,
  named,
  notes,
  PROJECT,
  prepareWork,
  provider,
  query,
  root,
  seen,
  shell,
  startUnder19,
  until,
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

  it.each([
    ['its conversation holds its mailbox', 'lead', 'race-conversation', process.pid, true],
    ['its conversation holds another mailbox', 'office', 'race-conversation', process.pid, true],
    ['another conversation holds its mailbox', 'lead', 'race-other', process.pid, true],
    ['the holder of its mailbox is dead', 'lead', 'race-conversation', 99_999_999, false],
    ['its mailbox was given up', 'lead', null, process.pid, false],
  ])(
    'T16276: a resume of a quiet session by another harness when %s',
    async (_, name, holds, pid, refuses) => {
      const lead = await startUnder19();
      const quiet = new Date(Date.now() - 6 * 60_000).toISOString();
      query(
        `UPDATE tasks_sessions SET started_at = '${quiet}', last_activity = '${quiet}' WHERE id = '${lead}' RETURNING id`,
      );
      const mailbox = {
        ...{ name, registered: true, retired: false },
        ...(holds
          ? { state: 'held', holder: { cli: 'claude', session_id: holds, pid } }
          : { state: 'available', claimable: true }),
      };
      writeFileSync(
        join(root, 'bin/agentmbx'),
        `#!/bin/sh\ntest "$1 $2" = 'identity list' || exit 1\necho '${JSON.stringify({ identities: [mailbox] })}'\n`,
        { mode: 0o755 },
      );
      const codex = {
        ...named,
        CLAUDE_CODE_SESSION_ID: undefined,
        CODEX_THREAD_ID: 'race-codex',
        CLEO_AGENTMBX_DISABLE: undefined,
        CLEO_AGENTMBX_BIN: join(root, 'bin/agentmbx'),
        MBX_HOME: join(root, 'mbx'),
      };
      const before = kept();
      const resumed = await shell(
        `cleo session resume ${lead} && cleo update T7000 --note taken >&2`,
        codex,
        'codex',
      );
      if (!refuses) {
        expect(resumed.code, resumed.label).toBe(0);
        expect(notes()).toContain('taken');
        return;
      }
      expect(resumed.body.error?.codeName, resumed.label).toBe('E_SESSION_UNBOUND');
      expect(resumed.body.error.message, resumed.label).toContain(`mailbox '${name}'`);
      expect(resumed.label).not.toContain(String(holds));
      expect(kept()).toEqual(before);
    },
    180_000,
  );

  it('T16276: a resume waits while AgentMBX does not answer, and works once it does or is absent', async () => {
    const lead = await startUnder19();
    const quiet = new Date(Date.now() - 6 * 60_000).toISOString();
    query(
      `UPDATE tasks_sessions SET started_at = '${quiet}', last_activity = '${quiet}' WHERE id = '${lead}' RETURNING id`,
    );
    const binary = join(root, 'bin/agentmbx');
    const codex = {
      ...named,
      CLAUDE_CODE_SESSION_ID: undefined,
      CODEX_THREAD_ID: 'race-codex',
      CLEO_AGENTMBX_DISABLE: undefined,
      CLEO_AGENTMBX_BIN: binary,
      MBX_HOME: join(root, 'mbx'),
    };
    const before = kept();
    const partial = { identities: [{ name: 'lead', registered: true, state: 'held' }] };
    for (const answer of ['exit 75', 'echo broken', `echo '${JSON.stringify(partial)}'`]) {
      writeFileSync(binary, `#!/bin/sh\n${answer}\n`, { mode: 0o755 });
      const refused = await shell(`cleo session resume ${lead}`, codex, 'codex');
      expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
      expect(refused.body.error.message, refused.label).toContain('AgentMBX did not say');
      expect(refused.body.error.fix, refused.label).toContain('Repeat this command');
      expect(kept()).toEqual(before);
    }
    writeFileSync(binary, '#!/bin/sh\necho \'{"identities":[]}\'\n', { mode: 0o755 });
    const taken = await shell(`cleo session resume ${lead}`, codex, 'codex');
    expect(taken.code, taken.label).toBe(0);
    // The next conversation finds the last program gone, and no AgentMBX at all.
    const absent = {
      ...codex,
      CODEX_THREAD_ID: 'race-codex-2',
      CLEO_AGENTMBX_BIN: `${binary}-none`,
    };
    const again = await shell(`cleo session resume ${lead}`, absent, 'codex');
    expect(again.code, again.label).toBe(0);
  }, 180_000);

  it.each([
    ['the live lead', {}],
    ['the live lead, without a tie to the session', { refused: true, child: false }],
    ['a caller while another conversation is the lead', { refused: true, seat: 'race-other' }],
    ['another agent in the conversation of the lead', { refused: true, agent: 'worker' }],
    ['the lead while the program on record still runs', { refused: true, program: 'live' }],
    ['a worker when the lead has ended and the seat is free', { refused: true, program: 'ended' }],
    ['the lead while AgentMBX reports an error', { refused: true, answer: 'exit 75' }],
    ['the lead while AgentMBX is slow', { refused: true, answer: 'exec sleep 20' }],
    ['the lead without AgentMBX', { refused: true, answer: null }],
  ] as Array<
    [
      string,
      {
        refused?: boolean;
        child?: boolean;
        seat?: string;
        agent?: string;
        program?: 'live' | 'ended';
        answer?: string | null;
      },
    ]
  >)(
    'T16276: an unnamed session that an earlier conversation started, written to by %s',
    async (_, { refused, child = true, seat = 'race-second', agent = 'lead', program, answer }) => {
      const lead = await startUnder19({});
      // An older release stored the lead without its name, and its own name as a child later.
      query(
        `UPDATE tasks_sessions SET agent_handle = NULL, agent_identifier = NULL WHERE id = '${lead}' RETURNING id`,
      );
      if (child) {
        const own = 'ses_20260101000200_cccccc';
        await insert(own, agent, Date.now() - 60_000);
        query(
          `UPDATE tasks_sessions SET parent_session_id = '${lead}' WHERE id = '${own}' RETURNING id`,
        );
      }
      const free = program === 'ended';
      const state = {
        ...{ key: PROJECT, epoch: 5, state: free ? 'expired' : 'live', evidence: null },
        head: {
          ...{ agent: 'lead', host: 'here', kind: 'appointment', authority: 'mode' },
          exp: new Date(Date.now() + (free ? -1 : 1) * 3_600_000).toISOString(),
        },
        liveness: free
          ? null
          : {
              ...{ state: 'active', authoritative: true, scope: 'native' },
              ...{ heartbeat_age_s: 1, stale_after_s: 600, session: { session_id: seat } },
            },
      };
      const binary = join(root, 'bin/agentmbx');
      writeFileSync(
        binary,
        `#!/bin/sh\ntest "$1 $2" = 'lead state' || exit 1\n${answer ?? `echo '${JSON.stringify(state)}'`}\n`,
        { mode: 0o755 },
      );
      const caller = {
        CLAUDE_CODE_SESSION_ID: 'race-second',
        ...{ CLEO_AGENT_ID: agent, CLEO_SESSION_ID: lead },
        CLEO_AGENTMBX_DISABLE: undefined,
        CLEO_AGENTMBX_BIN: answer === null ? `${binary}-none` : binary,
        MBX_HOME: join(root, 'mbx'),
      };
      const running =
        program &&
        shell(
          `cleo update T7000 --note first >&2 && echo $$ > pid && touch up; ${program === 'live' ? until('go') : 'true'}`,
          { CLEO_SESSION_ID: lead },
        );
      const audits = () => query('SELECT action, details_json FROM tasks_audit_log ORDER BY id');
      try {
        if (program) await seen('up');
        if (program === 'live') {
          // An unnamed session never records a later program beside its conversation (T15922).
          const pid = Number(readFileSync(join(root, 'pid'), 'utf8'));
          const startedAt = readProcessEntry(pid)?.startedAt;
          expect(startedAt).toBeTruthy();
          const key = `harness:claude:${pid}@${startedAt}|${conversation}`;
          await bindTerminalToSession(lead, root, [
            provider,
            { key, source: 'process', kind: 'harness' },
          ]);
        }
        if (free) await running;
        const before = [...kept(), audits()];
        const wrote = await shell('cleo update T7000 --note mine', caller);
        if (refused) {
          expect(wrote.body.error?.codeName, wrote.label).toBe('E_SESSION_UNBOUND');
          expect([...kept(), audits()]).toEqual(before);
          return;
        }
        expect(wrote.code, wrote.label).toBe(0);
        expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
      } finally {
        writeFileSync(join(root, 'go'), '');
        await running;
      }
      expect(holder('T7001')).toBe(lead);
      const rows = audits().filter((row) => row['action'] === 'session_lead_seat_resumed');
      expect(rows.map((row) => JSON.parse(String(row['details_json'])))).toEqual([
        {
          ...{ seat: 'lead@here', epoch: 5, previousConversations: [conversation] },
          conversation: 'env:CLAUDE_CODE_SESSION_ID=race-second',
        },
      ]);
      // Recorded: the same conversation goes on, in a new program and without AgentMBX.
      const again = await shell('cleo update T7000 --note again', {
        ...caller,
        CLEO_AGENTMBX_DISABLE: '1',
      });
      expect(again.code, again.label).toBe(0);
      expect(again.body.meta.sessionId, again.label).toBe(lead);
    },
    180_000,
  );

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
