import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Task } from '@cleocode/contracts';
import { readProcessEntry } from '@cleocode/core/sessions/terminal-identity';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { bindTerminalToSession, sessionsHeldByBindings } from '@cleocode/core/store/session-store';
import { buildFreshAcRows } from '@cleocode/core/tasks/ac-table';
import { describe, expect, it, vi } from 'vitest';
import {
  addTask,
  claim,
  conversation,
  deadHarness,
  holder,
  insert,
  LEAD,
  leaveRow,
  notes,
  printed,
  provider,
  query,
  root,
  session,
  shell,
  unattended,
  useSharedConversation,
} from './helpers/start-race.js';

/**
 * T15876: `session start --agent worker` in the lead's conversation. An older release moved the
 * conversation to the worker without a word; `bindTerminalToSession` alone still writes those rows.
 */
describe('a worker that starts by name only in the lead’s conversation', () => {
  useSharedConversation();

  it.each([
    'a dead process',
    'only its old conversation',
    'nothing',
  ])('lets a live lead write and review in its second session by id, which has %s on record', async (left) => {
    const reviewer = 'ses_20260101000400_eeeeee';
    const author = 'ses_20260101000500_ffffff';
    await insert(reviewer, 'reviewer', Date.now() - 60_000);
    const old = { ...provider, key: 'env:CLAUDE_CODE_SESSION_ID=race-old' };
    const died = { ...deadHarness, key: deadHarness.key.replace(conversation, old.key) };
    const count = left === 'nothing' ? 0 : left === 'a dead process' ? 2 : 1;
    const recorded = (rows: (typeof old | typeof died)[]) => rows.slice(0, count);
    await bindTerminalToSession(reviewer, root, recorded([old, died]));
    // A second one, in which the detached script acts first, with nothing but the id exported.
    const checker = 'ses_20260101000410_eeeee1';
    await insert(checker, 'checker', Date.now() - 60_000);
    const older = { ...old, key: 'env:CLAUDE_CODE_SESSION_ID=race-older' };
    const gone = {
      ...died,
      key: died.key.replace('900001', '900002').replace('race-old', 'race-older'),
    };
    await bindTerminalToSession(checker, root, recorded([older, gone]));
    await insert(author, 'author', Date.now() - 60_000);
    const accessor = await getTaskAccessor(root);
    const task = await accessor.loadSingleTask('T7001');
    const acceptance = ['One', 'Two', 'Three', 'Four'];
    await accessor.upsertSingleTask({ ...task, acceptance } as Task);
    await accessor.transaction((tx) => tx.insertAcRows(buildFreshAcRows('T7001', acceptance)));
    await claim('T7001', author);
    writeFileSync(
      join(root, '.cleo', 'config.json'),
      JSON.stringify({ lifecycle: { mode: 'strict' } }),
    );
    writeFileSync(
      join(root, 'detached.sh'),
      [
        '. ./say.sh; ps -o ppid= -p $$ >script.ppid',
        'export CLEO_SESSION_ID=$R CLEO_AGENT_ID=reviewer',
        'say script-own cleo update T7000 --note script-own',
        'say script-verdict cleo review verdict local --task T7001 --ac AC2 --met --reason "It does" --packet "$(cat packet)"',
        'say script-lead env CLEO_AGENT_ID=lead cleo update T7000 --note script-lead',
        'say script-bare env -u CLEO_AGENT_ID cleo update T7000 --note script-bare',
        "L=$(tr -d '\"\\n' <lead.id)",
        'say script-of-lead env CLEO_SESSION_ID=$L CLEO_AGENT_ID=lead cleo update T7000 --note script-of-lead',
        'say script-of-id env -u CLEO_AGENT_ID CLEO_SESSION_ID=$L cleo update T7000 --note script-of-id',
        'say script-only env -u CLEO_AGENT_ID CLEO_SESSION_ID=$C cleo review verdict local --task T7001 --ac AC3 --met --reason "It does" --packet "$(cat packet)"',
        'say script-as-lead env CLEO_AGENT_ID=lead cleo review verdict local --task T7001 --ac AC4 --met --reason "It does" --packet "$(cat packet)"',
        'say script-unset env -u CLEO_AGENT_ID cleo review verdict local --task T7001 --ac AC4 --met --reason "It does" --packet "$(cat packet)"',
        'touch script.done',
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'say.sh'),
      'say() { n=$1; shift; "$@" >$n.json 2>$n.err; echo $? >$n.code; }\n',
    );
    const at = (name: string) => join(root, name);
    const ran = (name: string) => {
      const label = ['code', 'json', 'err'].map((end) =>
        readFileSync(at(`${name}.${end}`), 'utf8'),
      );
      return { code: Number(label[0]), label: `${name}: ${label.join('\n')}` };
    };
    const lead = shell(
      [
        '. ./say.sh; git config user.email a@b.c; git config user.name author',
        'git checkout -q -b main; git commit -q --allow-empty -m init; git checkout -q -b task/T7001',
        'echo done >work.txt; git add work.txt; git commit -q -m "feat: T7001 work"',
        `export R=${reviewer} C=${checker} CLEO_AGENT_ID=lead`,
        'say start cleo session start --agent lead --field /data/id; cat start.json >lead.id',
        'say evidence cleo verify T7001 --gate implemented --evidence "commit:$(git rev-parse HEAD);files:work.txt;satisfies:T7001#AC1;satisfies:T7001#AC2;satisfies:T7001#AC3;satisfies:T7001#AC4"',
        // Changed by T16276: this lead has no checkpoint, and a helper with a session of its own
        // looks the same. A second session whose program is gone needs one resume.
        ...(left === 'a dead process'
          ? [
              'say early env -u CLEO_AGENT_ID CLEO_SESSION_ID=$R cleo update T7000 --note early',
              'say resume1 env CLEO_SESSION_ID=$R CLEO_AGENT_ID=reviewer cleo session resume $R',
              'say resume2 env -u CLEO_AGENT_ID CLEO_SESSION_ID=$C cleo session resume $C',
            ]
          : []),
        'say own env CLEO_SESSION_ID=$R CLEO_AGENT_ID=reviewer cleo update T7000 --note own',
        'say lead1 cleo update T7000 --note lead1',
        'say leadname env CLEO_SESSION_ID=$R cleo update T7000 --note leadname',
        'say lead2 cleo update T7000 --note lead2',
        'say bare env -u CLEO_AGENT_ID CLEO_SESSION_ID=$R cleo update T7000 --note bare',
        "say packet cleo review packet local --task T7001 --field /data/packetSha256; tr -d '\"\\n' <packet.json >packet",
        'say verdict env CLEO_SESSION_ID=$R CLEO_AGENT_ID=reviewer cleo review verdict local --task T7001 --ac AC1 --met --reason "It does" --packet "$(cat packet)"',
        '(nohup /bin/sh detached.sh >/dev/null 2>&1 &)',
        'while [ ! -e script.done ]; do sleep 0.1; done; touch ready; while [ ! -e stop ]; do sleep 0.1; done',
        'cleo update T7000 --note last',
      ].join('\n'),
    );
    try {
      await vi.waitFor(() => expect(existsSync(at('ready'))).toBe(true), 120_000);
      for (const name of ['start', 'evidence', 'packet'])
        expect(ran(name).code, ran(name).label).toBe(0);
      if (left === 'a dead process') {
        expect(ran('early').code, ran('early').label).toBe(24);
        expect(ran('early').label).toContain(`cleo session resume ${reviewer}`);
        for (const name of ['resume1', 'resume2']) expect(ran(name).code, ran(name).label).toBe(0);
      }
      const id = readFileSync(at('lead.id'), 'utf8').trim();
      const wrote = { own: reviewer, lead1: id, leadname: reviewer, lead2: id, bare: reviewer };
      const script = { 'script-own': reviewer, 'script-lead': reviewer, 'script-bare': reviewer };
      // The lead's own script writes beside its live program, by name and id or by the id alone.
      const ofLead = { 'script-of-lead': id, 'script-of-id': id };
      for (const [name, by] of Object.entries({ ...wrote, ...script, ...ofLead })) {
        expect(ran(name).code, ran(name).label).toBe(0);
        const said = JSON.parse(readFileSync(at(`${name}.json`), 'utf8'));
        expect(said.meta.sessionId, ran(name).label).toBe(by);
      }
      // The session's own agent stands in the record.
      const verdicts = {
        verdict: 'reviewer',
        'script-verdict': 'reviewer',
        'script-unset': 'reviewer',
      };
      for (const [name, by] of Object.entries({ ...verdicts, 'script-only': 'checker' })) {
        expect(ran(name).code, ran(name).label).toBe(0);
        expect(ran(name).label).toContain(`"${by}"`);
      }
      // T14852: never under another agent's exported name; the fix is the call above.
      expect(ran('script-as-lead').code, ran('script-as-lead').label).toBe(6);
      expect(ran('script-as-lead').label).toContain('Unset CLEO_AGENT_ID');
      expect(readFileSync(at('script.ppid'), 'utf8').trim()).toBe('1');
      expect((await sessionsHeldByBindings([reviewer], root)).get(reviewer)).toBe('live-harness');
      // The reviewer session now runs in the lead's program: nobody else gets it by its id, and a
      // worker that inherited the lead's id does not get the lead's.
      for (const [env, agent] of [
        [reviewer, undefined],
        [reviewer, 'reviewer'],
        [id, 'worker'],
      ]) {
        const other = await shell('cleo update T7000 --note stranger', {
          CLAUDE_CODE_SESSION_ID: 'race-second',
          CLEO_SESSION_ID: env,
          CLEO_AGENT_ID: agent,
        });
        expect([24, 27], other.label).toContain(other.code);
      }
      expect(notes()).not.toContain('stranger');
    } finally {
      writeFileSync(at('stop'), '');
    }
    const last = await lead;
    expect(last.code, last.label).toBe(0);
    expect(last.body.meta.sessionId, last.label).toBe(readFileSync(at('lead.id'), 'utf8').trim());
  }, 240_000);

  it.each([
    'with',
    'without',
  ])('lets a lead %s the lead’s seat go on in its second session that still has an old claim', async (seat) => {
    const reviewer = 'ses_20260101000400_eeeeee';
    await insert(reviewer, 'reviewer', Date.now() - 60_000);
    const old = { ...provider, key: 'env:CLAUDE_CODE_SESSION_ID=race-old' };
    const died = { ...deadHarness, key: deadHarness.key.replace(conversation, old.key) };
    await bindTerminalToSession(reviewer, root, [old, died]);
    await claim('T7001', reviewer);
    // One with a claim and no process on record: nobody can tell whether it still runs.
    const checker = 'ses_20260101000410_eeeee1';
    await insert(checker, 'checker', Date.now() - 60_000);
    await bindTerminalToSession(checker, root, [
      { ...old, key: 'env:CLAUDE_CODE_SESSION_ID=race-older' },
    ]);
    await addTask('T7002');
    await claim('T7002', checker);
    const lead = 'ses_20260101000000_aaaaaa';
    await insert(lead, 'lead', Date.now() - 60_000);
    await bindTerminalToSession(lead, root, [provider, deadHarness]);
    const none = { tasks: [], prs: [], workers: [], jobs: [], mail: [], openPrHeads: [] };
    const omitted = { tasks: 0, prs: 0, workers: 0, jobs: 0, mail: 0, openPrHeads: 0 };
    if (seat === 'with')
      await (await getTaskAccessor(root)).setMetaValue('lead_checkpoint', {
        ...{ version: 1, phase: 'active', at: new Date().toISOString(), externalAt: null },
        ...{ sessionId: lead, agent: 'lead', officeEpoch: null, taskId: null, intent: null },
        ...{ ...none, omitted, warnings: [] },
      });
    const wrote = await shell(
      `cleo update T7000 --note mine >&2; CLEO_SESSION_ID=${reviewer} cleo update T7001 --note second`,
      { CLEO_AGENT_ID: 'lead' },
    );
    if (seat === 'without') {
      expect(wrote.code, wrote.label).toBe(24);
      expect(wrote.body.error.fix).toContain("put 'env -u CLEO_AGENT_ID' before this command");
      // Changed by T16276: without the seat the id alone is no proof; the printed resume comes first.
      const resume = `env -u CLEO_AGENT_ID cleo session resume ${reviewer}`;
      expect(wrote.body.error.fix).toContain(`run '${resume}' once`);
      const again = await shell(
        `export CLEO_SESSION_ID=${reviewer}; ! env -u CLEO_AGENT_ID cleo update T7001 --note early >&2 && ${resume} >&2 && env -u CLEO_AGENT_ID cleo update T7001 --note second`,
        { CLEO_AGENT_ID: 'lead' },
      );
      expect(again.code, again.label).toBe(0);
      expect(again.body.meta.sessionId, again.label).toBe(reviewer);
    } else {
      expect(wrote.code, wrote.label).toBe(0);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(reviewer);
    }
    const unchecked = await shell('cleo update T7000 --note unchecked', {
      CLEO_AGENT_ID: 'checker',
      CLEO_SESSION_ID: checker,
    });
    expect(unchecked.code, unchecked.label).toBe(seat === 'without' ? 24 : 0);
    expect(holder('T7002')).toBe(checker);
    expect(holder('T7001')).toBe(reviewer);
  }, 120_000);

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
