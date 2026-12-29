import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { readProcessEntry } from '@cleocode/core/sessions/terminal-identity';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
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
  PACKAGE,
  printed,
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

  it('keeps a crashed lead’s session from a second live process of the returned lead’s conversation', async () => {
    const { lead, there } = await crashInWorktree();
    const copy = `'${join(root, 'claude')}' -c "cleo session resume ${lead} >'${root}/copy.json'; cleo update T7000 --note copy >&2; true"`;
    // The first process has a session of its own; the copy shares its conversation and name only.
    const first = await shell(
      `${there} && cleo update T7000 --note first >'${root}/first.json' && ${copy} && cleo update T7000 --note own`,
      { CLEO_AGENT_ID: 'lead', CLAUDE_CODE_SESSION_ID: 'race-new' },
    );
    expect(first.code, first.label).toBe(0);
    const own = JSON.parse(readFileSync(join(root, 'first.json'), 'utf8')).meta.sessionId;
    expect(first.body.meta.sessionId, first.label).toBe(own);
    expect(own).not.toBe(lead);
    const answer = JSON.parse(readFileSync(join(root, 'copy.json'), 'utf8'));
    expect(answer.success, JSON.stringify(answer)).toBe(false);
    // The first process is on record, so the refusal names it.
    expect(answer.error.message).toMatch(new RegExp(`${own} \\(pid \\d+\\) holds agent:lead`));
    expect(answer.error.fix).not.toContain(`session end --session ${lead}`);
    expect(String(notes())).not.toContain('copy');
    expect(holder('T7001')).toBe(lead);
  }, 180_000);

  it.each([
    ['node bin/cleo.js', `exec '${process.execPath}' '${PACKAGE}/bin/cleo.js' "$@"`],
    ['the installed sh launcher', `CLEO_PKG_DIR='${PACKAGE}'\n. "$CLEO_PKG_DIR/bin/launcher.sh"`],
  ])(
    'T16024: through %s, a lead writes while ps fails and its copy is refused',
    async (_how, start) => {
      writeFileSync(join(root, 'bin/cleo'), `#!/bin/sh\n${start}\n`);
      writeFileSync(join(root, 'failing-ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      // What the store holds, read beside the CLI just before and just after the refused copy.
      writeFileSync(
        join(root, 'dump.mjs'),
        `import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('.cleo/cleo.db', { readOnly: true });
const tables = ['tasks_tasks', 'tasks_sessions', 'session_terminal_bindings', 'tasks_audit_log'];
console.log(JSON.stringify(tables.map((name) => db.prepare('SELECT * FROM ' + name).all())));`,
      );
      const dump = `'${process.execPath}' dump.mjs`;
      const copy = `${dump} >before.json && '${root}/claude' -c "cleo update T7000 --note copy >copy.json; echo \\$? >copy.code" && ${dump} >after.json`;
      const own = await shell(
        `cleo session start --agent lead --field /data/id >own.id && mv failing-ps bin/ps && ${copy} && cleo update T7000 --note own`,
        { CLEO_AGENT_ID: 'lead' },
      );
      expect(own.code, own.label).toBe(0);
      expect(own.body.meta.sessionId).toBe(readFileSync(join(root, 'own.id'), 'utf8').trim());
      const refused = JSON.parse(readFileSync(join(root, 'copy.json'), 'utf8'));
      expect(refused.error?.codeName, JSON.stringify(refused)).toBe('E_SESSION_AMBIGUOUS');
      expect(refused.error.message).toContain('ps could not read your own process');
      expect(readFileSync(join(root, 'copy.code'), 'utf8').trim()).toBe('27');
      const [before, after] = ['before.json', 'after.json'].map((name) =>
        JSON.parse(readFileSync(join(root, name), 'utf8')),
      );
      expect(before[0]).toHaveLength(2);
      expect(after).toEqual(before);
      expect(String(notes())).toContain('own');
      expect(String(notes())).not.toContain('copy');
    },
    120_000,
  );

  it('never lets a named worker act by the inherited id of an unnamed lead', async () => {
    const lead = (await cli('session', 'start')).body.data.id;
    const claimed = await cli('claim', 'T7001');
    expect(claimed.code, claimed.label).toBe(0);
    const wrote = await shell("cleo update T7000 --note 'as lead'", {
      CLEO_AGENT_ID: 'worker',
      CLEO_SESSION_ID: lead,
    });
    if (wrote.code === 0) expect(wrote.body.meta.sessionId, wrote.label).not.toBe(lead);
    expect(holder('T7001')).toBe(lead);
  }, 120_000);

  it('works after its exported session ended, with the start it prints', async () => {
    await insert(LEAD, 'lead', Date.now() - 60_000);
    const first = (await cli('session', 'start', '--agent', 'me')).body.data.id;
    const env = { CLEO_SESSION_ID: first };
    const ended = await shell('cleo session end', env);
    expect(ended.code, ended.label).toBe(0);
    const refused = await shell("cleo update T7000 --note 'after end'", env);
    expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
    const [command = ''] = printed(refused.body.error.fix);
    const pasted = await shell(`${command} >&2 && cleo update T7000 --note pasted`, env);
    expect(pasted.code, pasted.label).toBe(0);
    expect(pasted.body.meta.sessionId, pasted.label).not.toBe(first);
    // A plain start is enough too: the ended id no longer hides the new binding.
    await shell(`cleo session end --session ${pasted.body.meta.sessionId}`, {
      CLEO_AGENT_ID: command.match(/CLEO_AGENT_ID=(\S+)/)?.[1],
    });
    const again = await shell('cleo session start --agent again', env);
    expect(again.code, again.label).toBe(0);
    const wrote = await shell('cleo update T7000 --note again', env);
    expect(wrote.code, wrote.label).toBe(0);
    expect(wrote.body.meta.sessionId, wrote.label).toBe(again.body.data.id);
  }, 180_000);

  it('suggests one name per conversation, or the caller’s own, and finds that session after a restart', async () => {
    await insert(LEAD, 'lead', Date.now() - 60_000);
    const suggested = async (thread: string, agent?: string) => {
      const env = {
        CLAUDE_CODE_SESSION_ID: undefined,
        CODEX_THREAD_ID: thread,
        CLEO_AGENT_ID: agent,
      };
      const status = await shell('cleo session status', env, 'codex');
      expect(status.code, status.label).toBe(0);
      return /--agent ([^' ]+)'/.exec(status.body.data.session.fix)?.[1];
    };
    // Codex ids of consecutive conversations share their first characters.
    const first = await suggested('01a2b6d9-234b-7000');
    expect(first).toMatch(/^agent-[0-9a-f]{6}$/);
    expect(await suggested('01a2b6d9-234b-7000')).toBe(first);
    expect(await suggested('01a2b6d9-3783-7000')).not.toBe(first);
    expect(await suggested('01a2b6d9-234b-7000', 'me')).toBe('me');
    expect(await suggested('01a2b6d9-234b-7000', 'lead')).toBe(first);

    // The earlier session of a caller named 'me' has ended, and its id is still exported.
    const ended = (await cli('session', 'start', '--agent', 'me')).body.data.id;
    await cli('session', 'end', '--session', ended);
    const env = { CLEO_AGENT_ID: 'me', CLEO_SESSION_ID: ended };
    const refused = await shell('cleo claim T7001', env);
    expect(refused.body.error?.fix, refused.label).toContain('--agent me');
    const [command = ''] = printed(refused.body.error.fix);
    const started = await shell(`${command} >&2 && cleo claim T7001`, env);
    expect(started.code, started.label).toBe(0);
    const restarted = await shell('cleo update T7001 --note restarted', env);
    expect(restarted.code, restarted.label).toBe(0);
    expect(restarted.body.meta.sessionId, restarted.label).toBe(holder('T7001'));
  }, 180_000);

  it('names AgentMBX when it ties the conversation to another live session, with a way on', async () => {
    const mine = (await cli('session', 'start', '--agent', 'me')).body.data.id;
    await insert(LEAD, 'lead', Date.now() - 60_000);
    await bindTerminalToSession(LEAD, root, [
      { ...provider, key: 'env:CLAUDE_CODE_SESSION_ID=race-earlier' },
    ]);
    let reported = LEAD;
    const daemon = createServer({ allowHalfOpen: true }, (socket) =>
      socket.once('data', (chunk) => {
        const { id, verb } = JSON.parse(
          Buffer.from(String(chunk).trim().split(' ')[1] ?? '', 'base64').toString('utf8'),
        );
        const reply =
          verb === 'session.join'
            ? { ok: true, data: { cleo_session_id: reported } }
            : {
                ok: true,
                data: { agentmbx: 'stub', rpc: [1], rpc_revision: 5, verbs: ['session.join'] },
              };
        socket.end(`${Buffer.from(JSON.stringify({ v: 1, id, ...reply })).toString('base64')}\n`);
      }),
    );
    mkdirSync(join(root, 'mbx'));
    writeFileSync(join(root, 'bin/agentmbx'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await new Promise<void>((done) => daemon.listen(join(root, 'mbx/mcp.sock'), done));
    const env = { CLEO_AGENTMBX_DISABLE: undefined, MBX_HOME: join(root, 'mbx') };
    const save = 'cleo update T7000 --note joined';
    try {
      const refused = await shell(save, env);
      expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
      expect(refused.body.error.message, refused.label).toContain(`AgentMBX`);
      expect(refused.body.error.message, refused.label).toContain(LEAD);
      const way = refused.body.error.fix.match(/'(export [^']+)'/)?.[1];
      const wrote = await shell(`${way} && ${save}`, env);
      expect(wrote.code, wrote.label).toBe(0);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(mine);
      // A stale record is no evidence: the session it names has ended.
      const accessor = await getTaskAccessor(root);
      reported = 'ses_20260101000200_cccccc';
      await insert(reported, 'old', Date.now() - 120_000);
      const [old] = (await accessor.loadSessions({})).filter((s) => s.id === reported);
      await accessor.upsertSingleSession({ ...old!, status: 'ended', endedAt: old!.startedAt });
      const after = await shell(save, env);
      expect(after.code, after.label).toBe(0);
    } finally {
      await new Promise((done) => daemon.close(done));
    }
  }, 180_000);

  it('names the crashed session of the same agent in a new conversation’s first refusal', async () => {
    await insert(LEAD, 'lead', Date.now() - 60_000);
    const key = 'env:CLAUDE_CODE_SESSION_ID=race-earlier';
    await bindTerminalToSession(LEAD, root, [
      { ...provider, key },
      { ...deadHarness, key: `harness:claude:900001@Thu Jan 1 00:00:00 1970|${key}` },
    ]);
    await claim('T7001', LEAD);
    for (const caller of [{ CLEO_AGENT_ID: 'lead' }, {}]) {
      const refused = await shell('cleo update T7000 --note silent', caller);
      expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
      expect(refused.body.error.message, refused.label).toMatch(
        /agent 'lead', holds T7001.*last active 20/,
      );
      expect(printed(refused.body.error.fix)[0], refused.label).toBe(`cleo session resume ${LEAD}`);
    }
    await leadSwitchesBack(`cleo session resume ${LEAD}`, LEAD, (text) =>
      shell(text, { CLEO_AGENT_ID: 'lead' }),
    );
    expect(holder('T7001')).toBe(LEAD);
  }, 180_000);

  it('keeps an ordinary user working after /clear gave the same process a new conversation', async () => {
    const cleared = 'export CLAUDE_CODE_SESSION_ID=race-cleared';
    const save = 'cleo update T7000 --note';
    const lead =
      'cleo session start --field /data/id --agent lead >lead.id && cleo claim T7001 >&2';
    const wrote = await shell(`${lead} && ${cleared} && ${save} cleared`);
    expect(wrote.code, wrote.label).toBe(0);
    const own = holder('T7001');
    expect(wrote.body.meta.sessionId, wrote.label).not.toBe(own);
    const back = `cleo session resume ${own}`;
    expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain(`run '${back}' to act as`);
  }, 180_000);
});
