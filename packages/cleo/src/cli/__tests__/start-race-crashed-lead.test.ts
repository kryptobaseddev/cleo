import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readProcessEntry } from '@cleocode/core/sessions/terminal-identity';
import { bindTerminalToSession } from '@cleocode/core/store/session-store';
import { describe, expect, it, vi } from 'vitest';
import {
  claim,
  cli,
  crashInWorktree,
  deadHarness,
  holder,
  insert,
  LEAD,
  leadSwitchesBack,
  line,
  notes,
  provider,
  query,
  root,
  session,
  shell,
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

  it('hands a crashed lead whose id is still exported over by a resume only', async () => {
    const started = await shell('cleo session start --agent lead', {
      CLAUDE_CODE_SESSION_ID: 'race-earlier',
    });
    const lead = started.body.data.id;
    const worker = (await cli('session', 'start', '--agent', 'worker')).body.data.id;
    const exported = (text: string) => shell(text, { CLEO_SESSION_ID: lead });
    // Changed by T16276: a helper inherits the id too, so it no longer hands the session over.
    const refused = await exported('cleo update T7000 --note inherited');
    expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
    expect(refused.body.error.fix, refused.label).toContain(`'cleo session resume ${lead}'`);
    expect(notes()).not.toContain('inherited');
    const plainly = await cli(...write);
    expect(plainly.body.meta.sessionId, plainly.label).toBe(worker);
    await leadSwitchesBack(`cleo session resume ${lead}`, lead, exported);
    expect(session(worker)).toBe('active');
  }, 180_000);

  it.each([
    'live',
    'unknown',
  ] as const)('never takes a session whose own conversation is %s', async (state) => {
    await insert(LEAD, 'lead', Date.now() - 60_000);
    const key = 'env:CLAUDE_CODE_SESSION_ID=race-earlier';
    const at = readProcessEntry(process.pid)?.startedAt;
    expect(at).toBeTruthy();
    await bindTerminalToSession(LEAD, root, [
      { key, source: 'CLAUDE_CODE_SESSION_ID', kind: 'provider' },
      ...(state === 'live'
        ? [
            {
              key: `harness:claude:${process.pid}@${at}|${key}`,
              source: 'process',
              kind: 'harness',
            } as const,
          ]
        : []),
    ]);
    // CLEO cannot tell who types here after a start by name only: it names the actor, not the lead.
    await cli('session', 'start', '--agent', 'worker');
    const wrote = await cli(...write);
    expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain("agent 'worker'");
    expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).not.toContain(LEAD);
    const held = `SELECT * FROM session_terminal_bindings WHERE session_id = '${LEAD}' ORDER BY binding_key`;
    const bindings = query(held);
    const named = { CLEO_AGENT_ID: 'lead' };
    for (const caller of [{}, { CLEO_SESSION_ID: LEAD }, { CLEO_AGENT_ID: 'worker' }, named]) {
      const refused = await shell(`cleo session resume ${LEAD}`, caller);
      expect(refused.code, refused.label).not.toBe(0);
      expect(refused.body.error.codeName, refused.label).toBe('E_SESSION_UNBOUND');
      const { fix } = refused.body.error;
      if (state === 'unknown' && caller === named) {
        // Changed by T16097: v2026.12.19 stored a lead started with only `--agent` exactly like
        // this, without a process. Nothing can ever prove its crash, so without a bounded wait the
        // returned lead is locked out for good. It is still refused now.
        const wait = /'cleo session resume (\S+)' in (\d+) seconds, or reopen the same conv/.exec(
          fix,
        );
        expect(wait?.[1], refused.label).toBe(LEAD);
        expect(Number(wait?.[2]), refused.label).toBeGreaterThan(0);
        expect(Number(wait?.[2]), refused.label).toBeLessThanOrEqual(300);
      } else expect(fix, refused.label).not.toContain('cleo session resume');
    }
    expect(query(held)).toEqual(bindings);
  }, 180_000);

  it('gives a lead that has no session one of its own with the printed command', async () => {
    await insert(WORKER, 'worker', Date.now() - 60_000);
    await bindTerminalToSession(WORKER, root, [provider, deadHarness]);
    await claim('T7001', WORKER);
    const wrote = await cli(...write);
    expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toMatch(
      /run 'export CLEO_AGENT_ID=(\S+) && cleo session start --agent \1'/,
    );
    const started = await cli('session', 'start', '--agent', 'lead');
    expect(started.code, started.label).toBe(0);
    const lead = started.body.data.id;
    const named = (text: string) => shell(text, { CLEO_AGENT_ID: 'lead' });
    await leadSwitchesBack('true', lead, named);
    workerIsIntact();
    // The crash after that is recoverable too: the start recorded its process.
    const later = await shell(`cleo session resume ${lead}`, {
      CLAUDE_CODE_SESSION_ID: 'race-later',
    });
    expect(later.code, later.label).toBe(0);
  }, 180_000);

  it('lets a worker act by its session id alone in the lead’s process, but not a second copy', async () => {
    // One harness process: the lead's, in which the worker started by name.
    const start = 'cleo session start --field /data/id --agent';
    const byId = 'CLEO_SESSION_ID=$id cleo';
    // No start inside $(…): that forks a second process of the harness.
    const both = `${start} lead >&2 && ${start} worker > worker.id && read id < worker.id && export id && ${byId} claim T7001 >&2 && ${byId} update T7000 --note first`;
    const worked = await shell(both);
    expect(worked.code, worked.label).toBe(0);
    const worker = worked.body.meta.sessionId;
    expect(holder('T7001')).toBe(worker);
    expect(query(`SELECT agent_handle AS a FROM tasks_sessions WHERE id = '${worker}'`)).toEqual([
      { a: 'worker' },
    ]);

    // Beside that live process, another one of the same conversation is a real second copy.
    const copied = await shell(
      `id=${worker}; export id; ${byId} session resume $id >&2 && '${join(root, 'claude')}' -c "${byId} update T7000 --note second; exit \\$?"`,
    );
    expect(copied.code, copied.label).not.toBe(0);
    expect(copied.body.error?.codeName ?? copied.body.error?.code, copied.label).toMatch(
      /E_SESSION_(DUPLICATE_HOLDER|AMBIGUOUS)/,
    );
    expect(notes()).not.toContain('second');
  }, 180_000);

  it.each([
    ['a plain shell', 'plainsh', undefined],
    ['a new conversation', 'claude', 'race-new'],
  ])(
    'gives a crashed lead its worktree session back in %s, after a write without a name there',
    async (_where, program, conversationId) => {
      const { lead, there } = await crashInWorktree();
      // As in v2026.12.19: the first write gets a session of its own, and the resume leaves it.
      const back = await shell(
        `${there} && cleo update T7000 --note first >&2 && cleo session resume ${lead} >&2 && cleo update T7001 --note back`,
        { CLEO_AGENT_ID: 'lead', CLAUDE_CODE_SESSION_ID: conversationId },
        program,
      );
      expect(back.code, back.label).toBe(0);
      expect(back.body.meta.sessionId, back.label).toBe(lead);
      expect(holder('T7001')).toBe(lead);

      // The session it left, still active under its name, does not block it after the next crash.
      const again = await shell(
        `${there} && cleo session resume ${lead} >&2 && cleo update T7001 --note again`,
        { CLEO_AGENT_ID: 'lead', CLAUDE_CODE_SESSION_ID: 'race-third' },
      );
      expect(again.code, again.label).toBe(0);
      expect(again.body.meta.sessionId, again.label).toBe(lead);
    },
    180_000,
  );

  it('keeps a running lead in its session that an older release resumed beside the dead conversation', async () => {
    const named = { CLEO_AGENT_ID: 'lead' };
    const crashed = await shell('cleo session start --agent lead >&2 && cleo claim T7001', named);
    expect(crashed.code, crashed.label).toBe(0);
    const lead = holder('T7001');
    const dead = query('SELECT * FROM session_terminal_bindings ORDER BY rowid DESC');
    const running = shell(
      `cleo session resume ${lead} >&2 && touch up; while [ ! -e go ]; do sleep 0.1; done; cleo update T7001 --note upgraded >&2 && cleo session resume ${lead} >&2 && touch back; while [ ! -e done ]; do sleep 0.1; done; cleo update T7001 --note still`,
      { ...named, CLAUDE_CODE_SESSION_ID: 'race-second' },
    );
    try {
      await vi.waitFor(() => expect(existsSync(join(root, 'up'))).toBe(true), 60_000);
      // v2026.12.19 left these rows in place, ahead of the new ones.
      for (const row of dead)
        query(
          `INSERT INTO session_terminal_bindings (rowid, ${Object.keys(row).join(', ')}) SELECT min(rowid) - 1, ${Object.values(
            row,
          )
            .map((value) => (typeof value === 'number' ? value : `'${value}'`))
            .join(', ')} FROM session_terminal_bindings RETURNING session_id`,
        );
      // Before and after the lead's own resume, a second live process of its conversation gets nothing.
      const refuseCopy = async () => {
        for (const command of [`session resume ${lead}`, 'update T7001 --note copy']) {
          const copy = await shell(`cleo ${command}`, {
            ...named,
            CLAUDE_CODE_SESSION_ID: 'race-second',
          });
          expect(copy.code, copy.label).not.toBe(0);
        }
      };
      await refuseCopy();
      writeFileSync(join(root, 'go'), '');
      await vi.waitFor(() => expect(existsSync(join(root, 'back'))).toBe(true), 60_000);
      await refuseCopy();
    } finally {
      writeFileSync(join(root, 'go'), '');
      writeFileSync(join(root, 'done'), '');
    }
    const wrote = await running;
    expect(wrote.code, wrote.label).toBe(0);
    expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
    // The same conversation in a new process returns by itself.
    const restarted = await shell('cleo update T7001 --note restarted', {
      ...named,
      CLAUDE_CODE_SESSION_ID: 'race-second',
    });
    expect(restarted.code, restarted.label).toBe(0);
    expect(restarted.body.meta.sessionId, restarted.label).toBe(lead);
  }, 180_000);

  it('keeps a running lead’s session from a plain shell that gives only its name (T16018)', async () => {
    const { lead, there } = await crashInWorktree();
    const named = { CLEO_AGENT_ID: 'lead' };
    const byName = { ...named, CLAUDE_CODE_SESSION_ID: undefined };
    const rows = () =>
      query(
        `SELECT * FROM session_terminal_bindings WHERE session_id = '${lead}' ORDER BY rowid DESC`,
      );
    const crashed = rows();
    // v2026.12.19 stored the worktree and name of a plain shell that resumed, but no process.
    const visit = await shell(`${there} && cleo session resume ${lead}`, byName, 'plainsh');
    expect(visit.code, visit.label).toBe(0);
    const left = [
      ...rows().filter((row) => String(row['binding_key']).endsWith('/wt|agent:lead')),
      ...crashed,
    ];
    expect(left.length).toBe(crashed.length + 1);
    const running = shell(
      `${there} && cleo session resume ${lead} >&2 && echo $$ > '${root}/up'; while [ ! -e '${root}/go' ]; do sleep 0.1; done; cleo update T7001 --note still`,
      { ...named, CLAUDE_CODE_SESSION_ID: 'race-second' },
    );
    const take = (command: string) => shell(`${there} && cleo ${command}`, byName, 'plainsh');
    try {
      await vi.waitFor(
        () => expect(readFileSync(join(root, 'up'), 'utf8')).toMatch(/\d+\n/),
        60_000,
      );
      const pid = readFileSync(join(root, 'up'), 'utf8').trim();
      for (const row of left)
        query(
          `INSERT OR IGNORE INTO session_terminal_bindings (rowid, ${Object.keys(row).join(', ')}) SELECT min(rowid) - 1, ${Object.values(
            row,
          )
            .map((value) => (typeof value === 'number' ? value : `'${value}'`))
            .join(', ')} FROM session_terminal_bindings RETURNING session_id`,
        );
      const before = rows();
      expect(String(before.at(-1)?.['binding_key'])).not.toContain('race-second');
      for (const command of ['update T7001 --note taken', `session resume ${lead}`]) {
        const refused = await take(command);
        expect(refused.code, refused.label).not.toBe(0);
        expect(refused.body.error.message, refused.label).toContain(`(pid ${pid})`);
      }
      expect(rows()).toEqual(before);
    } finally {
      writeFileSync(join(root, 'go'), '');
    }
    const wrote = await running;
    expect(wrote.code, wrote.label).toBe(0);
    expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
    // With the lead gone too, the same shell gets the session, as in v2026.12.19.
    const back = await take(`session resume ${lead} >&2 && cleo update T7001 --note back`);
    expect(back.code, back.label).toBe(0);
    expect(back.body.meta.sessionId, back.label).toBe(lead);
  }, 180_000);
});
