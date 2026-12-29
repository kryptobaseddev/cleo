import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readProcessEntry } from '@cleocode/core/sessions/terminal-identity';
import { bindTerminalToSession } from '@cleocode/core/store/session-store';
import { describe, expect, it, vi } from 'vitest';
import {
  deadHarness,
  holder,
  insert,
  LEAD,
  leaveRow,
  printed,
  provider,
  query,
  root,
  session,
  shell,
  unattended,
  useSharedConversation,
} from './helpers/start-race.js';

/** Apart from start-race-second-session.test.ts so that neither file sets the length of a run (T16073). */
describe('who may act beside a live or crashed lead', () => {
  useSharedConversation();

  it('keeps a crashed lead’s session from a worker with another name that inherited its id', async () => {
    const lead = await shell(
      'cleo session start --agent lead --field /data/id >lead.id; cleo claim T7001',
      { CLEO_AGENT_ID: 'lead' },
    );
    expect(lead.code, lead.label).toBe(0);
    const id = String(holder('T7001'));
    const inherited = { CLEO_SESSION_ID: id, CLEO_AGENT_ID: 'worker' };
    for (const conversationId of ['race-conversation', 'race-second']) {
      const env = { ...inherited, CLAUDE_CODE_SESSION_ID: conversationId };
      const refused = await shell('cleo update T7000 --note worker', env);
      expect(refused.code, refused.label).toBe(24);
      const command = printed(refused.body.error.fix).at(-1);
      const own = await shell(
        `${command} >&2; cleo update T7000 --note own; code=$?; unset CLEO_AGENT_ID; export CLEO_SESSION_ID=${id} CLEO_AGENT_ID=worker; cleo update T7000 --note worker >&2 && code=99; exit $code`,
        env,
      );
      expect(own.code, own.label).toBe(0);
      expect(own.body.meta.sessionId, own.label).not.toBe(id);
    }
    const back = await shell('cleo update T7001 --note back', {
      CLEO_SESSION_ID: id,
      CLEO_AGENT_ID: 'lead',
    });
    expect(back.code, back.label).toBe(0);
    expect(back.body.meta.sessionId, back.label).toBe(id);
    expect(holder('T7001')).toBe(id);
  }, 180_000);

  it('lets a job that no agent runs write beside a live lead, and end no session that runs', async () => {
    const lead = shell(
      'cleo session start --agent lead --field /data/id >lead.id && cleo claim T7001 >&2 && touch up; while [ ! -e stop ]; do sleep 0.1; done; cleo update T7000 --note still',
      { CLEO_AGENT_ID: 'lead' },
    );
    try {
      await vi.waitFor(() => expect(existsSync(join(root, 'up'))).toBe(true), 60_000);
      const id = String(holder('T7001'));
      for (const act of ['cleo done T7000', 'cleo complete T7000']) {
        const judged = await unattended(act);
        expect(judged.out, act).not.toContain('E_SESSION');
        expect(judged.out, act).toMatch(/E_|"success":true/);
      }
      for (const job of [
        'cleo update T7000 --note cron',
        // A person's terminal tab names no agent either.
        'TERM_SESSION_ID=tab cleo update T7000 --note tab',
        // A host without `ps`.
        `PATH=${root}/bin cleo update T7000 --note bare-host`,
        "cleo add 'Found by a job' --type saga --acceptance a --acceptance b --acceptance c --acceptance d --acceptance e",
        "cleo memory observe 'the job saw it' --title job",
        'cleo backup add',
        "cleo docs add T7000 --content '# Job note' --slug job-note --type note",
      ]) {
        const done = await unattended(job);
        expect(done.code, done.out).toBe(0);
        expect(done.out).not.toContain(id);
      }
      const bare = await unattended('CLEO_IMPLICIT_SESSION=0 cleo update T7000 --note bare');
      expect(bare.code, bare.out).toBe(0);
      expect(bare.out).toContain('W_SESSION_UNBOUND');
      query(
        `UPDATE tasks_sessions SET last_activity = '${new Date(Date.now() - 36_000_000).toISOString()}' WHERE id = '${id}' RETURNING id`,
      );
      const swept = await unattended('cleo session end --stale 3h --apply');
      expect(swept.code, swept.out).toBe(0);
      expect(session(id), swept.out).toBe('active');
      // A session that the caller names is ended or suspended on purpose, as before.
      for (const [act, status] of [
        ['cleo session end --session', 'ended'],
        ['cleo session suspend', 'suspended'],
      ]) {
        const peer = `ses_202601010006${status === 'ended' ? '00_aaaaa1' : '01_aaaaa2'}`;
        await insert(peer, 'peer', Date.now());
        await bindTerminalToSession(peer, root, [
          {
            key: `harness:claude:${process.pid}@${readProcessEntry(process.pid)?.startedAt}|env:CLAUDE_CODE_SESSION_ID=race-peer`,
            source: 'process',
            kind: 'harness',
          },
        ]);
        const named = await unattended(`${act} ${peer}`);
        expect(named.code, named.out).toBe(0);
        expect(session(peer), named.out).toBe(status);
      }
      // Another session's claim and the lead's checkpoint still need an identity.
      for (const act of [
        'cleo claim T7001 --take-over',
        'cleo unclaim T7001 --force-claim',
        'cleo update T7001 --checkpoint-task T7001 --note mine',
        'cleo memory decision-store --decision "Use it" --rationale "It works"',
      ]) {
        const refused = await unattended(act);
        expect(refused.code, refused.out).toBe(24);
      }
      expect(holder('T7001')).toBe(id);
    } finally {
      writeFileSync(join(root, 'stop'), '');
    }
    const still = await lead;
    expect(still.code, still.label).toBe(0);
    expect(still.body.meta.sessionId, still.label).toBe(holder('T7001'));
  }, 180_000);

  it('gives the loser of two simultaneous resumes a command that works', async () => {
    await insert(LEAD, 'lead', Date.now() - 60_000);
    await bindTerminalToSession(LEAD, root, [provider, deadHarness]);
    const resume = (name: string, other: string) =>
      shell(
        `cleo session resume ${LEAD} >${name}.json; echo $? >${name}.code; while [ ! -s ${other}.code ]; do sleep 0.1; done; cat ${name}.json; exit $(cat ${name}.code)`,
        { CLAUDE_CODE_SESSION_ID: name },
      );
    const both = await Promise.all([
      resume('conv-one', 'conv-two'),
      resume('conv-two', 'conv-one'),
    ]);
    const losers = both.filter((one) => one.code !== 0);
    expect(losers, both.map((one) => one.label).join('\n')).toHaveLength(1);
    const command = printed(losers[0]?.body.error.fix).at(-1);
    const loser = both[0] === losers[0] ? 'conv-one' : 'conv-two';
    const own = await shell(`${command} >&2 && cleo claim T7001`, {
      CLAUDE_CODE_SESSION_ID: loser,
    });
    expect(own.code, own.label).toBe(0);
    expect(own.body.meta.sessionId, own.label).not.toBe(LEAD);
  }, 180_000);

  it('keeps the lead in its session after /clear beside a row an older release left for a refused copy', async () => {
    const lead = shell(
      [
        'export CLEO_AGENT_ID=lead',
        'cleo session start --agent lead >&2; cleo claim T7001 >&2; touch started',
        'while [ ! -e go ]; do sleep 0.1; done; export CLAUDE_CODE_SESSION_ID=race-cleared',
        'cleo update T7001 --note cleared',
      ].join('\n'),
    );
    await vi.waitFor(() => readFileSync(join(root, 'started')), { timeout: 60_000 });
    leaveRow(process.pid);
    writeFileSync(join(root, 'go'), '');
    const wrote = await lead;
    expect(wrote.code, wrote.label).toBe(0);
    expect(wrote.body.meta.sessionId, wrote.label).toBe(holder('T7001'));
  }, 180_000);
});
